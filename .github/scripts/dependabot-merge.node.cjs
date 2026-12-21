const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const processPR = require('./dependabot-merge.cjs');

const SHA = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const request = {pull_number: 300, head_sha: SHA};
const green = () => [
    'Build and Publish',
    'Build and Publish (Build Azure DevOps Extension Build Extension for Visual Studio Marketplace)'
].map(name => ({name, status: 'completed', conclusion: 'success', app: {id: 9426}}));

function fixture() {
    const state = {
        pr: {
            state: 'open', merged: false, draft: false,
            user: {login: 'dependabot[bot]', type: 'Bot'},
            head: {sha: SHA, ref: 'dependabot/npm_and_yarn/tmp-0.2.7', repo: {full_name: 'owner/repo'}},
            base: {ref: 'main'}, changed_files: 1, commits: 1,
            mergeable: true, mergeable_state: 'unstable'
        },
        files: [{filename: 'package-lock.json', status: 'modified'}],
        commits: [{author: {login: 'dependabot[bot]'}, committer: {login: 'dependabot[bot]'}}],
        checks: green(), statuses: [], comments: [], reviews: [],
        behind: 0, base: BASE, old: true, merges: [], posted: [], reads: [], messages: [],
        prReads: 0, baseReads: 0, ciReads: 0,
        protection: {
            enforce_admins: {enabled: true},
            required_status_checks: {
                strict: true,
                checks: green().map(check => ({context: check.name, app_id: 9426}))
            }
        }
    };
    const github = {
        rest: {
            repos: {
                get: async () => ({data: {full_name: 'owner/repo', default_branch: 'main', allow_merge_commit: true}}),
                getBranchProtection: async () => ({data: state.protection}),
                getBranch: async () => {
                    state.baseReads++;
                    return {data: {commit: {sha: state.base}}};
                },
                compareCommitsWithBasehead: async () => ({data: {behind_by: state.behind}}),
                listCommitStatusesForRef: () => state.statuses,
                getCommit: async () => ({data: {commit: {committer: {
                    date: new Date(Date.now() - (state.old ? 3600000 : 1000)).toISOString()
                }}}})
            },
            pulls: {
                get: async () => {
                    state.prReads++;
                    state.onRead?.();
                    return {data: structuredClone(state.pr)};
                },
                listFiles: () => state.files,
                listCommits: () => state.commits,
                listReviews: () => state.reviews,
                merge: async args => {
                    state.merges.push(args);
                    state.pr.merged = true;
                    state.pr.state = 'closed';
                    state.pr.merge_commit_sha = 'c'.repeat(40);
                    return {data: {merged: true}};
                }
            },
            checks: {
                listForRef: () => {
                    state.ciReads++;
                    state.onCI?.();
                    return state.checks;
                }
            },
            issues: {
                listComments: () => state.comments,
                createComment: async args => { state.posted.push(args); }
            },
            users: {getAuthenticated: async () => ({data: {id: 42}})}
        },
        paginate: async (method, args) => {
            state.reads.push(args);
            return structuredClone(method());
        }
    };
    const core = {
        info: message => state.messages.push(message),
        summary: {addRaw() { return this; }, async write() {}}
    };
    return {state, github, run: () => processPR({github, core, context: {repo: {owner: 'owner', repo: 'repo'}}}, request)};
}

test('merges a green UNSTABLE PR with no legacy statuses, pinned to the inspected SHA', async () => {
    const {state, run} = fixture();
    await run();
    assert.deepEqual(state.merges, [{owner: 'owner', repo: 'repo', pull_number: 300, sha: SHA, merge_method: 'merge'}]);
    assert.equal(state.pr.merged, true);
    assert.equal(state.posted.length, 0);
    assert.ok(state.reads.filter(args => args.ref).every(args => args.ref === SHA));
});

test('accepts verified web-flow rebases but rejects unverified web-flow commits', async () => {
    for (const verified of [true, false]) {
        const {state, run} = fixture();
        state.commits[0].committer.login = 'web-flow';
        state.commits[0].commit = {verification: {verified}};
        await run();
        assert.equal(state.merges.length, verified ? 1 : 0);
    }
});

for (const mode of ['pending', 'failed', 'skipped', 'legacy-pending', 'legacy-failed']) {
    test(`does not merge ${mode} CI`, async () => {
        const {state, run} = fixture();
        if (mode.startsWith('legacy-')) state.statuses = [{context: 'ci', state: mode.slice(7)}];
        else if (mode === 'pending') state.checks[0].status = 'in_progress';
        else state.checks[0].conclusion = mode === 'failed' ? 'failure' : 'skipped';
        await run();
        assert.equal(state.merges.length, 0);
        assert.equal(state.posted.length, 0);
    });
}

test('ignores a superseded legacy failure, but not a failure in another context', async () => {
    const {state, run} = fixture();
    state.statuses = [{context: 'ci', state: 'success'}, {context: 'ci', state: 'failure'}];
    await run();
    assert.equal(state.merges.length, 1);
    const other = fixture();
    other.state.statuses = [{context: 'ci', state: 'success'}, {context: 'other', state: 'failure'}];
    await other.run();
    assert.equal(other.state.merges.length, 0);
});

test('rebases a behind branch instead of using stale green checks, and deduplicates requests', async () => {
    const {state, run} = fixture();
    state.behind = 1;
    await run();
    assert.equal(state.merges.length, 0);
    assert.match(state.posted[0].body, /^@dependabot rebase\n/);
    state.comments = [{body: state.posted[0].body, user: {id: 42}}];
    await run();
    assert.equal(state.posted.length, 1);
});

for (const checks of [[], green().slice(0, 1), green().map(check => ({...check, app: {id: 1}}))]) {
    test(`missing or untrusted CI (${checks.length} checks) gets one bounded recovery, never a merge`, async () => {
        const {state, run} = fixture();
        state.checks = checks;
        state.old = false;
        await run();
        assert.equal(state.posted.length, 0);
        state.old = true;
        await run();
        assert.match(state.posted[0].body, /^@dependabot recreate\n/);
        state.comments = [{body: state.posted[0].body, user: {id: 42}}];
        await run();
        assert.equal(state.posted.length, 1);
        assert.equal(state.merges.length, 0);
    });
}

for (const mode of ['not-strict', 'admin-bypass', 'wrong-app', 'missing-check', 'missing-policy', 'unreadable-policy']) {
    test(`refuses merging with ${mode} protection`, async () => {
        const {state, github, run} = fixture();
        if (mode === 'not-strict') state.protection.required_status_checks.strict = false;
        if (mode === 'admin-bypass') state.protection.enforce_admins.enabled = false;
        if (mode === 'wrong-app') state.protection.required_status_checks.checks[0].app_id = 1;
        if (mode === 'missing-check') state.protection.required_status_checks.checks.pop();
        if (mode === 'missing-policy') state.protection = {};
        if (mode === 'unreadable-policy') {
            github.rest.repos.getBranchProtection = async () => {
                throw Object.assign(new Error('Forbidden'), {status: 403});
            };
            await run();
            assert.match(state.messages.at(-1), /blocked; branch protection could not be verified/);
        } else {
            await assert.rejects(run, /requires strict|Forbidden/);
        }
        assert.equal(state.merges.length, 0);
    });
}

for (const recovery of ['rebase', 'recreate']) {
    for (const spoof of ['other-user', 'missing-user', 'missing-command', 'wrong-command']) {
        test(`ignores ${spoof} marker for ${recovery}`, async () => {
            const {state, run} = fixture();
            if (recovery === 'rebase') state.behind = 1;
            else state.checks = [];
            const marker = recovery === 'rebase' ?
                `<!-- dependabot-merge:rebase:${SHA}:${BASE} -->` :
                '<!-- dependabot-merge:recreate -->';
            const comment = {body: `@dependabot ${recovery}\n\n${marker}`, user: {id: 42}};
            if (spoof === 'other-user') comment.user.id = 99;
            if (spoof === 'missing-user') delete comment.user;
            if (spoof === 'missing-command') comment.body = marker;
            if (spoof === 'wrong-command') comment.body = `@dependabot ignore\n\n${marker}`;
            state.comments = [comment];
            await run();
            assert.equal(state.posted.length, 1);
            assert.match(state.posted[0].body, new RegExp(`^@dependabot ${recovery}\\n`));
            assert.equal(state.merges.length, 0);
        });
    }
}

test('deduplicates workflow-bot recovery comments when the token cannot read its authenticated user', async () => {
    const {state, github, run} = fixture();
    state.behind = 1;
    state.comments = [{
        body: `@dependabot rebase\n\n<!-- dependabot-merge:rebase:${SHA}:${BASE} -->`,
        user: {login: 'github-actions[bot]'}
    }];
    github.rest.users.getAuthenticated = async () => {
        throw Object.assign(new Error('Resource not accessible by integration'), {status: 403});
    };
    await run();
    assert.equal(state.posted.length, 0);
    assert.equal(state.merges.length, 0);
});

test('does not trust another bot recovery comment when authenticated-user access is denied', async () => {
    const {state, github, run} = fixture();
    state.behind = 1;
    state.comments = [{
        body: `@dependabot rebase\n\n<!-- dependabot-merge:rebase:${SHA}:${BASE} -->`,
        user: {login: 'another-bot[bot]'}
    }];
    github.rest.users.getAuthenticated = async () => {
        throw Object.assign(new Error('Resource not accessible by integration'), {status: 403});
    };
    await run();
    assert.equal(state.posted.length, 1);
    assert.equal(state.merges.length, 0);
});

const workflow = fs.readFileSync(`${__dirname}/../workflows/dependabot-merge.md`, 'utf8');
const compiledWorkflow = fs.readFileSync(`${__dirname}/../workflows/dependabot-merge.lock.yml`, 'utf8');
const outputScript = workflow.match(/            script: \|\n([\s\S]*?)\n---/)[1]
    .split('\n').map(line => line.slice(14)).join('\n');

test('processor uses the workflow token with only its required permissions', () => {
    const sourceJob = workflow.match(/    process-dependabot-pr:\n([\s\S]*?)\n---/)[1];
    const compiledJob = compiledWorkflow.match(/  process_dependabot_pr:\n([\s\S]*?)\n  safe_outputs:/)[1];
    for (const job of [sourceJob, compiledJob]) {
        assert.match(job, /contents:\s*write/);
        assert.match(job, /issues:\s*write/);
        assert.match(job, /pull-requests:\s*write/);
        assert.match(job, /github-token:\s*\$\{\{\s*secrets\.DEPENDABOT_MERGE_TOKEN\s*\|\|\s*secrets\.GH_AW_GITHUB_TOKEN\s*\|\|\s*secrets\.GITHUB_TOKEN\s*\}\}/);
    }
});

for (const conclusion of [undefined, '', 'failure', 'warning', 'skipped', 'success']) {
    test(`safe-output script rejects detection=${conclusion} unless explicitly successful`, async () => {
        let outputRead = false;
        let handled = false;
        const sandbox = {
            process: {env: {GH_AW_DETECTION_CONCLUSION: conclusion, GH_AW_AGENT_OUTPUT: 'output.json'}},
            github: {}, context: {}, core: {},
            require: name => {
                if (name === 'node:fs') return {
                    readFileSync: () => {
                        outputRead = true;
                        return JSON.stringify({items: [{type: 'process_dependabot_pr', ...request}]});
                    }
                };
                assert.equal(name, './.github/scripts/dependabot-merge.cjs');
                return async () => { handled = true; };
            }
        };
        const action = vm.runInNewContext(`(async () => {${outputScript}\n})()`, sandbox);
        if (conclusion === 'success') {
            await action;
            assert.equal(outputRead, true);
            assert.equal(handled, true);
        } else {
            await assert.rejects(action, /Threat detection must explicitly succeed/);
            assert.equal(outputRead, false);
            assert.equal(handled, false);
        }
    });
}

for (const mode of ['human', 'fork', 'draft', 'other-base', 'human-commit', 'human-committer', 'workflow-file', 'partial-files', 'partial-commits', 'blocked', 'requested-changes']) {
    test(`refuses ${mode}`, async () => {
        const {state, run} = fixture();
        if (mode === 'human') state.pr.user.login = 'person';
        if (mode === 'fork') state.pr.head.repo.full_name = 'other/repo';
        if (mode === 'draft') state.pr.draft = true;
        if (mode === 'other-base') state.pr.base.ref = 'release';
        if (mode === 'human-commit') state.commits[0].author.login = 'person';
        if (mode === 'human-committer') state.commits[0].committer.login = 'person';
        if (mode === 'workflow-file') state.files[0].filename = '.github/workflows/ci.yml';
        if (mode === 'partial-files') state.pr.changed_files = 2;
        if (mode === 'partial-commits') state.pr.commits = 2;
        if (mode === 'blocked') state.pr.mergeable_state = 'blocked';
        if (mode === 'requested-changes') state.reviews = [{user: {login: 'reviewer'}, state: 'CHANGES_REQUESTED'}];
        await run();
        assert.equal(state.merges.length, 0);
        assert.equal(state.posted.length, 0);
    });
}

for (const mode of ['head', 'base']) {
    test(`stops when ${mode} changes during processing`, async () => {
        const {state, run} = fixture();
        state.onRead = () => {
            if (state.prReads < 2) return;
            if (mode === 'head') state.pr.head.sha = 'd'.repeat(40);
            if (mode === 'base') state.base = 'e'.repeat(40);
        };
        await run();
        assert.equal(state.merges.length, 0);
    });
}

test('stops if CI is rerun during processing', async () => {
    const {state, run} = fixture();
    state.onCI = () => {
        if (state.ciReads === 2) state.checks[0].status = 'in_progress';
    };
    await run();
    assert.equal(state.merges.length, 0);
});

test('API errors are surfaced without a merge or recovery write', async () => {
    const {state, github, run} = fixture();
    github.rest.checks.listForRef = () => { throw new Error('Forbidden'); };
    await assert.rejects(run, /Forbidden/);
    assert.equal(state.merges.length, 0);
    assert.equal(state.posted.length, 0);
});
