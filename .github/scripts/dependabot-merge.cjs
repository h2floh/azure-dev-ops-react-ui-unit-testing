const {isDeepStrictEqual} = require('node:util');

const FILES = new Set(['package.json', 'package-lock.json', 'azure-devops-extension.json']);
const BOTS = new Set(['dependabot[bot]', 'github-actions[bot]']);
const CHECKS = [
    'Build and Publish',
    'Build and Publish (Build Azure DevOps Extension Build Extension for Visual Studio Marketplace)'
];
const RECREATE_MARKER = '<!-- dependabot-merge:recreate -->';

module.exports = async function processPR({github, context, core}, request) {
    const number = request.pull_number;
    const sha = request.head_sha;
    if (!Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{40}$/.test(sha)) {
        throw new Error('Invalid PR number or head SHA');
    }
    const repo = context.repo;
    const args = {...repo, pull_number: number};
    const result = async (message) => {
        core.info(message);
        await core.summary.addRaw(message).write();
    };
    const {data: repository} = await github.rest.repos.get(repo);
    const base = repository.default_branch;
    const getBase = async () => (await github.rest.repos.getBranch({...repo, branch: base})).data.commit.sha;
    const getPR = async () => (await github.rest.pulls.get(args)).data;
    const isEligible = (pr) => pr.state === 'open' && !pr.merged && !pr.draft &&
        pr.user.login === 'dependabot[bot]' && pr.user.type === 'Bot' &&
        pr.head.repo?.full_name === repository.full_name &&
        pr.base.ref === base && pr.head.ref.startsWith('dependabot/') &&
        pr.head.sha === sha && !pr.auto_merge;
    const pr = await getPR();
    if (!isEligible(pr)) return result(`#${number}: skipped; PR identity, state, or head changed.`);
    const baseSha = await getBase();
    const files = await github.paginate(github.rest.pulls.listFiles, {...args, per_page: 100});
    if (!files.length || files.length !== pr.changed_files ||
        files.some(file => !FILES.has(file.filename) || file.status !== 'modified')) {
        return result(`#${number}: skipped; changes exceed the dependency-update file allowlist.`);
    }
    const commits = await github.paginate(github.rest.pulls.listCommits, {...args, per_page: 100});
    if (!commits.length || commits.length !== pr.commits) {
        return result(`#${number}: skipped; commit history is incomplete.`);
    }
    const isBotCommit = (commit) => BOTS.has(commit.author?.login) &&
        (BOTS.has(commit.committer?.login) ||
         (commit.committer?.login === 'web-flow' && commit.commit?.verification?.verified));
    const botOnly = commits.every(isBotCommit);
    const isVersionBump = async (commit) => {
        if (commit.parents?.length !== 1 ||
            commit.commit?.message?.split('\n')[0] !== 'bumping patch version number') return false;
        const {data: detail} = await github.rest.repos.getCommit({...repo, ref: commit.sha});
        if (detail.files?.length !== 1 || detail.files[0].filename !== 'azure-devops-extension.json' ||
            detail.files[0].status !== 'modified') return false;
        const manifests = await Promise.all([commit.parents[0].sha, commit.sha].map(async ref => {
            const {data: file} = await github.rest.repos.getContent({
                ...repo, path: 'azure-devops-extension.json', ref
            });
            if (file.type !== 'file' || file.encoding !== 'base64' || !file.content) {
                throw new Error('Version-bump manifest content is unavailable');
            }
            return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
        }));
        const [before, after] = manifests;
        const version = /^(\d+)\.(\d+)\.(\d+)$/;
        if (typeof before.version !== 'string' || typeof after.version !== 'string') return false;
        const oldVersion = version.exec(before.version);
        const newVersion = version.exec(after.version);
        if (!oldVersion || !newVersion || oldVersion[1] !== newVersion[1] ||
            oldVersion[2] !== newVersion[2] ||
            BigInt(newVersion[3]) !== BigInt(oldVersion[3]) + 1n) return false;
        return isDeepStrictEqual({...before, version: after.version}, after);
    };
    for (const commit of commits) {
        if (isBotCommit(commit)) continue;
        if (commit.parents?.length === 2 && commit.committer?.login === 'web-flow' &&
            commit.commit?.verification?.verified &&
            commit.commit.message.split('\n')[0] === `Merge branch '${base}' into ${pr.head.ref}`) {
            const {data: ancestry} = await github.rest.repos.compareCommitsWithBasehead({
                ...repo, basehead: `${commit.parents[1].sha}...${baseSha}`
            });
            if (['ahead', 'identical'].includes(ancestry.status)) continue;
        }
        if (await isVersionBump(commit)) continue;
        return result(`#${number}: skipped; branch includes edits outside bot updates, verified base merges, or version-only workflow bumps.`);
    }
    const comments = await github.paginate(github.rest.issues.listComments, {
        ...repo, issue_number: number, per_page: 100
    });
    const hasRecoveryRequest = async (command, marker) => {
        let actor;
        try {
            ({data: actor} = await github.rest.users.getAuthenticated());
        } catch (error) {
            if (error.status !== 403) throw error;
            return comments.some(comment => comment.user?.login === 'github-actions[bot]' &&
                comment.body?.split(/\r?\n/)[0] === command && comment.body.includes(marker));
        }
        return comments.some(comment => comment.user?.id === actor.id &&
            comment.body?.split(/\r?\n/)[0] === command && comment.body.includes(marker));
    };
    const unchanged = async () => isEligible(await getPR()) && await getBase() === baseSha;
    const comment = async (body) => {
        if (!await unchanged()) return result(`#${number}: deferred; head or base changed.`);
        await github.rest.issues.createComment({...repo, issue_number: number, body});
        return result(`#${number}: requested ${body.split('\n')[0]}; reassess on a later run.`);
    };

    // Compare ancestry, not only mergeable_state, which GitHub computes asynchronously.
    const {data: comparison} = await github.rest.repos.compareCommitsWithBasehead({
        ...repo, basehead: `${baseSha}...${sha}`
    });
    if (comparison.behind_by > 0 || pr.mergeable_state === 'dirty') {
        const marker = `<!-- dependabot-merge:rebase:${sha}:${baseSha} -->`;
        if (await hasRecoveryRequest('@dependabot rebase', marker)) {
            return result(`#${number}: waiting for the already-requested Dependabot rebase.`);
        }
        return comment(`@dependabot rebase\n\n${marker}`);
    }

    const ciState = async (additionalChecks = []) => {
        const checks = await github.paginate(github.rest.checks.listForRef, {
            ...repo, ref: sha, filter: 'latest', per_page: 100
        });
        const statuses = await github.paginate(github.rest.repos.listCommitStatusesForRef, {
            ...repo, ref: sha, per_page: 100
        });
        // The API returns newest first; ignore only superseded statuses in the same context.
        const latestStatuses = [...new Map(statuses.toReversed().map(status => [status.context, status])).values()];
        if (checks.some(check => check.status !== 'completed') ||
            latestStatuses.some(status => status.state === 'pending')) return 'pending';
        if (checks.some(check => check.conclusion !== 'success') ||
            latestStatuses.some(status => status.state !== 'success')) return 'failed';
        const expected = [...CHECKS.map(context => ({context, app_id: 9426})), ...additionalChecks];
        return expected.every(required => checks.some(check =>
            check.name === required.context && check.app?.id === required.app_id)) ? 'green' : 'missing';
    };
    const ci = await ciState();
    if (ci === 'pending') {
        return result(`#${number}: waiting for current-head CI.`);
    }
    if (ci === 'failed') {
        return result(`#${number}: blocked by unsuccessful current-head CI; no merge or automatic retry.`);
    }
    if (ci === 'missing') {
        if (!botOnly) {
            return result(`#${number}: missing CI on a branch with base merges or version-workflow commits; manual recovery required, not recreation.`);
        }
        const {data: commit} = await github.rest.repos.getCommit({...repo, ref: sha});
        const age = Date.now() - Date.parse(commit.commit.committer.date);
        if (!Number.isFinite(age) || age < 30 * 60 * 1000) {
            return result(`#${number}: waiting for expected Azure DevOps checks to appear.`);
        }
        if (await hasRecoveryRequest('@dependabot recreate', RECREATE_MARKER)) {
            return result(`#${number}: missing CI after one recreation; manual investigation required.`);
        }
        return comment(`@dependabot recreate\n\n${RECREATE_MARKER}`);
    }
    const reviews = await github.paginate(github.rest.pulls.listReviews, {...args, per_page: 100});
    const latestReviews = new Map();
    for (const review of reviews) {
        if (review.state !== 'COMMENTED' && review.state !== 'PENDING') {
            latestReviews.set(review.user.login, review.state);
        }
    }
    if ([...latestReviews.values()].includes('CHANGES_REQUESTED')) {
        return result(`#${number}: blocked by an unresolved change-request review.`);
    }
    if (await ciState() !== 'green') return result(`#${number}: deferred; CI changed during review.`);
    if (!await unchanged()) return result(`#${number}: deferred; head or base changed.`);
    const current = await getPR();
    if (!isEligible(current) || !current.mergeable ||
        !['clean', 'unstable'].includes(current.mergeable_state)) {
        return result(`#${number}: blocked by branch protection or unresolved mergeability.`);
    }
    if (!repository.allow_merge_commit) throw new Error('Merge commits are disabled; review the merge policy');
    // The merge API pins only the head. Strict server-side checks close the base-update race.
    let protection;
    try {
        ({data: protection} = await github.rest.repos.getBranchProtection({...repo, branch: base}));
    } catch (error) {
        if (error.status === 403) {
            return result(`#${number}: blocked; branch protection could not be verified.`);
        }
        if (error.status !== 404) throw error;
    }
    if (protection) {
        const required = protection.required_status_checks;
        if (required?.strict !== true || protection.enforce_admins?.enabled !== true ||
            !CHECKS.every(name => required.checks?.some(check => check.context === name && check.app_id === 9426))) {
            throw new Error('Merging requires strict up-to-date branch protection, enforced for admins, with both Azure Pipelines checks pinned to app 9426');
        }
    } else {
        const required = [
            {context: CHECKS[1], app_id: 9426},
            {context: 'CodeQL', app_id: 57789}
        ];
        let compliant = false;
        try {
            const rules = await github.paginate('GET /repos/{owner}/{repo}/rules/branches/{branch}', {
                ...repo, branch: base, per_page: 100
            });
            const ids = [...new Set(rules.filter(rule => rule.type === 'required_status_checks' &&
                rule.parameters?.strict_required_status_checks_policy === true &&
                Number.isSafeInteger(rule.ruleset_id) &&
                required.every(check => rule.parameters.required_status_checks?.some(status =>
                    status.context === check.context && status.integration_id === check.app_id)))
                .map(rule => rule.ruleset_id))];
            if (!ids.length) {
                return result(`#${number}: blocked; effective rulesets must require strict up-to-date Azure Pipelines and CodeQL checks pinned to their apps.`);
            }
            for (const id of ids) {
                const {data: ruleset} = await github.request('GET /repos/{owner}/{repo}/rulesets/{ruleset_id}', {
                    ...repo, ruleset_id: id, includes_parents: true
                });
                // A PAT owned by an administrator can use an always-bypass grant.
                if (ruleset.enforcement === 'active' && Array.isArray(ruleset.bypass_actors) &&
                    ruleset.bypass_actors.length === 0) {
                    compliant = true;
                    break;
                }
            }
        } catch (error) {
            if ([403, 404].includes(error.status)) {
                return result(`#${number}: blocked; effective ruleset protection or bypass actors could not be verified.`);
            }
            throw error;
        }
        if (!compliant) {
            return result(`#${number}: blocked; the required-check ruleset must be active with an empty bypass list, including administrators.`);
        }
        if (await ciState(required) !== 'green') {
            return result(`#${number}: deferred; ruleset-required current-head checks are missing, untrusted, or no longer green.`);
        }
        if (!await unchanged()) return result(`#${number}: deferred; head or base changed.`);
    }
    const {data: merged} = await github.rest.pulls.merge({...args, sha, merge_method: 'merge'});
    if (!merged.merged) throw new Error(`Merge did not complete: ${merged.message}`);
    const verified = await getPR();
    if (!verified.merged) throw new Error('Merge response could not be verified');
    return result(`#${number}: merged inspected head ${sha}; merge commit ${verified.merge_commit_sha}.`);
};
