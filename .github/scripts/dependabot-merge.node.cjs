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
        commitDetails: {}, manifests: {}, ancestryStatus: 'ahead',
        checks: green(), statuses: [], comments: [], reviews: [],
        behind: 0, base: BASE, old: true, merges: [], posted: [], reads: [], messages: [],
        prReads: 0, baseReads: 0, ciReads: 0,
        rules: [], ruleset: {enforcement: 'active', bypass_actors: []}, ruleReads: [],
        protection: {
            enforce_admins: {enabled: true},
            required_status_checks: {
                strict: true,
                checks: green().map(check => ({context: check.name, app_id: 9426}))
            }
        }
    };
    const github = {
        request: async (route, args) => {
            assert.equal(route, 'GET /repos/{owner}/{repo}/rulesets/{ruleset_id}');
            if (state.rulesets) return {data: structuredClone(state.rulesets[args.ruleset_id])};
            assert.equal(args.ruleset_id, 123);
            return {data: structuredClone(state.ruleset)};
        },
        rest: {
            repos: {
                get: async () => ({data: {full_name: 'owner/repo', default_branch: 'main', allow_merge_commit: true}}),
                getBranchProtection: async () => ({data: state.protection}),
                getBranch: async () => {
                    state.baseReads++;
                    return {data: {commit: {sha: state.base}}};
                },
                compareCommitsWithBasehead: async () => ({data: {
                    behind_by: state.behind, status: state.ancestryStatus
                }}),
                listCommitStatusesForRef: () => state.statuses,
                getContent: async ({ref}) => {
                    assert.ok(Object.hasOwn(state.manifests, ref), `Unexpected manifest ref ${ref}`);
                    return {data: {type: 'file', encoding: 'base64',
                        content: Buffer.from(JSON.stringify(state.manifests[ref])).toString('base64')}};
                },
                getCommit: async ({ref}) => ({data: state.commitDetails[ref] ?? {commit: {committer: {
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
            if (typeof method === 'string') {
                assert.equal(method, 'GET /repos/{owner}/{repo}/rules/branches/{branch}');
                assert.equal(args.branch, 'main');
                state.ruleReads.push(args);
                if (state.rulesError) throw state.rulesError;
                return structuredClone(state.rules);
            }
            return structuredClone(method());
        }
    };
    const core = {
        info: message => state.messages.push(message),
        summary: {addRaw() { return this; }, async write() {}}
    };
    return {state, github, run: () => processPR({github, core, context: {repo: {owner: 'owner', repo: 'repo'}}}, request)};
}

function addVersionBump(state) {
    const parent = 'c'.repeat(40);
    state.commits.push({
        sha: SHA, author: {login: 'person'}, committer: {login: 'person'},
        parents: [{sha: parent}],
        commit: {message: 'bumping patch version number\n\nSigned-off-by: person'}
    });
    state.pr.commits++;
    state.commitDetails[SHA] = {files: [{filename: 'azure-devops-extension.json', status: 'modified'}]};
    state.manifests[parent] = {id: 'extension', version: '0.1.187', files: [{path: 'dist'}]};
    state.manifests[SHA] = {...state.manifests[parent], version: '0.1.188'};
}

function addBaseMerge(state) {
    state.commits.push({
        sha: 'd'.repeat(40), author: {login: 'person'}, committer: {login: 'web-flow'},
        parents: [{sha: 'c'.repeat(40)}, {sha: BASE}],
        commit: {
            message: `Merge branch 'main' into ${state.pr.head.ref}`,
            verification: {verified: true}
        }
    });
    state.pr.commits++;
}

test('merges a Dependabot update with human-attributed main synchronizations and workflow version bumps', async () => {
    const {state, run} = fixture();
    addBaseMerge(state);
    addVersionBump(state);
    await run();
    assert.equal(state.merges.length, 1);
    assert.equal(state.merges[0].sha, SHA);
    assert.equal(state.posted.length, 0);
});

for (const mode of ['unverified', 'foreign-parent', 'octopus', 'wrong-branch', 'non-web-flow']) {
    test(`rejects ${mode} human-attributed merge`, async () => {
        const {state, run} = fixture();
        addBaseMerge(state);
        const commit = state.commits.at(-1);
        if (mode === 'unverified') commit.commit.verification.verified = false;
        if (mode === 'foreign-parent') state.ancestryStatus = 'diverged';
        if (mode === 'octopus') commit.parents.push({sha: SHA});
        if (mode === 'wrong-branch') commit.commit.message = "Merge branch 'other'";
        if (mode === 'non-web-flow') commit.committer.login = 'person';
        await run();
        assert.equal(state.merges.length, 0);
        assert.equal(state.posted.length, 0);
        assert.match(state.messages.at(-1), /edits outside/);
    });
}

for (const mode of ['extra-file', 'renamed-file', 'manifest-edit', 'nested-edit', 'minor-bump',
    'patch-jump', 'no-bump', 'invalid-version', 'wrong-title', 'no-parent']) {
    test(`rejects a human-attributed version bump with ${mode}`, async () => {
        const {state, run} = fixture();
        addVersionBump(state);
        if (mode === 'extra-file') state.commitDetails[SHA].files.push({filename: 'package.json', status: 'modified'});
        if (mode === 'renamed-file') state.commitDetails[SHA].files[0].status = 'renamed';
        if (mode === 'manifest-edit') state.manifests[SHA].id = 'different-extension';
        if (mode === 'nested-edit') state.manifests[SHA].files = [{path: 'malicious'}];
        if (mode === 'minor-bump') state.manifests[SHA].version = '0.2.0';
        if (mode === 'patch-jump') state.manifests[SHA].version = '0.1.189';
        if (mode === 'no-bump') state.manifests[SHA].version = '0.1.187';
        if (mode === 'invalid-version') state.manifests[SHA].version = 'not-a-version';
        if (mode === 'wrong-title') state.commits.at(-1).commit.message = 'manual edit';
        if (mode === 'no-parent') state.commits.at(-1).parents = [];
        await run();
        assert.equal(state.merges.length, 0);
        assert.equal(state.posted.length, 0);
        assert.match(state.messages.at(-1), /edits outside/);
    });
}

test('surfaces unavailable manifest evidence without merging or recovering', async () => {
    const {state, github, run} = fixture();
    addVersionBump(state);
    github.rest.repos.getContent = async () => ({data: {type: 'file', encoding: 'none'}});
    await assert.rejects(run, /manifest content is unavailable/);
    assert.equal(state.merges.length, 0);
    assert.equal(state.posted.length, 0);
});

for (const addCommit of [addVersionBump, addBaseMerge]) {
    test(`does not recreate missing CI after ${addCommit.name}`, async () => {
        const {state, run} = fixture();
        addCommit(state);
        state.checks = [];
        await run();
        assert.equal(state.merges.length, 0);
        assert.equal(state.posted.length, 0);
        assert.match(state.messages.at(-1), /manual recovery required/);
    });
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

function useRuleset(state, github) {
    github.rest.repos.getBranchProtection = async () => {
        throw Object.assign(new Error('Branch not protected'), {status: 404});
    };
    state.rules = [{
        type: 'required_status_checks', ruleset_id: 123,
        parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: [
                {context: green()[1].name, integration_id: 9426},
                {context: 'CodeQL', integration_id: 57789}
            ]
        }
    }];
    state.checks.push({name: 'CodeQL', status: 'completed', conclusion: 'success', app: {id: 57789}});
}

test('accepts effective strict ruleset protection with pinned Azure and CodeQL checks and no bypass actors', async () => {
    const {state, github, run} = fixture();
    useRuleset(state, github);
    await run();
    assert.equal(state.merges.length, 1);
    assert.equal(state.merges[0].sha, SHA);
    assert.equal(state.ruleReads.length, 1);
});

test('accepts a later compliant ruleset when an earlier matching one is bypassable', async () => {
    const {state, github, run} = fixture();
    useRuleset(state, github);
    state.rules.push({...structuredClone(state.rules[0]), ruleset_id: 456});
    state.rulesets = {
        123: {enforcement: 'active', bypass_actors: [{actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always'}]},
        456: {enforcement: 'active', bypass_actors: []}
    };
    await run();
    assert.equal(state.merges.length, 1);
});

for (const mode of ['missing-rules', 'not-strict', 'wrong-azure-app', 'wrong-codeql-app', 'missing-codeql',
    'missing-source', 'admin-bypass', 'app-bypass', 'pull-request-bypass', 'unknown-bypass', 'evaluate', 'disabled']) {
    test(`rejects ${mode} ruleset protection`, async () => {
        const {state, github, run} = fixture();
        useRuleset(state, github);
        const rule = state.rules[0];
        if (mode === 'missing-rules') state.rules = [];
        if (mode === 'not-strict') rule.parameters.strict_required_status_checks_policy = false;
        if (mode === 'wrong-azure-app') rule.parameters.required_status_checks[0].integration_id = 1;
        if (mode === 'wrong-codeql-app') rule.parameters.required_status_checks[1].integration_id = 1;
        if (mode === 'missing-codeql') rule.parameters.required_status_checks.pop();
        if (mode === 'missing-source') delete rule.ruleset_id;
        if (mode === 'admin-bypass') state.ruleset.bypass_actors = [{actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always'}];
        if (mode === 'app-bypass') state.ruleset.bypass_actors = [{actor_id: 1, actor_type: 'Integration', bypass_mode: 'always'}];
        if (mode === 'pull-request-bypass') state.ruleset.bypass_actors = [{actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request'}];
        if (mode === 'unknown-bypass') delete state.ruleset.bypass_actors;
        if (mode === 'evaluate' || mode === 'disabled') state.ruleset.enforcement = mode;
        await run();
        assert.equal(state.merges.length, 0);
        assert.equal(state.posted.length, 0);
        assert.match(state.messages.at(-1), /blocked;/);
    });
}

for (const mode of ['missing', 'wrong-app', 'pending', 'failed', 'base-changed', 'head-changed']) {
    test(`does not merge if ruleset CI revalidation finds ${mode}`, async () => {
        const {state, github, run} = fixture();
        useRuleset(state, github);
        state.onCI = () => {
            if (state.ciReads !== 3) return;
            if (mode === 'missing') state.checks.pop();
            if (mode === 'wrong-app') state.checks.at(-1).app.id = 1;
            if (mode === 'pending') state.checks.at(-1).status = 'in_progress';
            if (mode === 'failed') state.checks.at(-1).conclusion = 'failure';
            if (mode === 'base-changed') state.base = 'e'.repeat(40);
            if (mode === 'head-changed') state.pr.head.sha = 'e'.repeat(40);
        };
        await run();
        assert.equal(state.merges.length, 0);
        assert.match(state.messages.at(-1), /deferred;/);
    });
}

for (const stage of ['rules', 'source']) {
    for (const status of [403, 404, 500]) {
        test(`fails closed when ${stage} lookup returns ${status}`, async () => {
            const {state, github, run} = fixture();
            useRuleset(state, github);
            const error = Object.assign(new Error('API error'), {status});
            if (stage === 'rules') state.rulesError = error;
            else github.request = async () => { throw error; };
            if (status === 500) await assert.rejects(run, /API error/);
            else {
                await run();
                assert.match(state.messages.at(-1), /could not be verified/);
            }
            assert.equal(state.merges.length, 0);
            assert.equal(state.posted.length, 0);
        });
    }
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
        assert.equal(state.ruleReads.length, 0);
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
