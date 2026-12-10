#!/usr/bin/env node
// Generate git_desk_prepare.operation from Action and OperationRequest in src/types.ts.
// Run with --check to verify the committed catalogue without changing it.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const TYPES = path.join(root, 'src/types.ts');
const CATALOGUE = path.join(root, 'static/mcp-tools.core.json');
const TOOL = 'git_desk_prepare';

const EXCLUDED = new Set(['repo', 'taskPaths', 'keepWorktree', 'conflictChoice']);

const LIMITS = {
    version: { maxLength: 256 },
    message: { minLength: 1, maxLength: 5000 },
    mainline: { type: 'integer', minimum: 1, maximum: 16 },
    paths: { minItems: 1, maxItems: 5000 },
};
const STRING_LIMIT = 4096;

const FIELD_NOTES = {
    version: 'Repository version returned by status or repositories. Read it again after any change.',
    paths: 'Paths relative to the repository root, separated with forward slashes.',
    includePointers: 'Explicitly allow reviewed submodule pointer changes. Defaults to false.',
    message: 'Message to use verbatim.',
    branch: 'Local branch name.',
    newBranch: 'New local branch name.',
    remote: 'Remote name.',
    revision: 'Full commit SHA (40 or 64 hex digits).',
    mainline: 'Parent number for a merge commit, starting at 1.',
    remoteBranch: 'Remote-tracking reference such as refs/remotes/origin/main.',
    upstreamRevision: 'Full current SHA of the chosen remote-tracking reference.',
    tag: 'Tag name.',
    tagKind: 'Tag type, lightweight or annotated.',
    tagObject: 'Object ID from the tags query to pin the tag being deleted.',
    mergeVersion: 'Version from the merge query.',
    rebaseVersion: 'Snapshot version from rebaseStatus.',
    remoteVersion: 'remoteVersion from the remotes query.',
    url: 'Remote URL.',
    stashRef: 'Stash reference such as stash@{0}.',
    stashPart: 'Part of the stash snapshot to restore (tracked worktree, index or untracked files).',
    includeUntracked: 'Also include untracked files.',
    restoreIndex: 'Restore the saved index too.',
    reopenPrefab: 'Close a clean Prefab, pull, reopen it and restore selection by node path. Unsaved changes still block the pull. Only available in the Creator project.',
    lines: 'File, partialVersion (as lines.version) and changed line IDs returned by diff with view=lines.',
    resolution: 'Use path and conflict.version from diff with area=conflict. Select stage2 or stage3 only when listed in sideChoices. An edited resolution backs up and saves up to 200000 characters before a separate mark-resolved step. For a submodule use a full SHA from conflict.submodule.choices. The index changes without moving the checkout.',
};

// Required fields, optional fields and narrower constraints for each operation.
const ACTIONS = {
    forkResetPreferred: { summary: 'Reset the root and initialized submodules to a preferred branch. This overwrites local commits and tracked changes.', required: ['branch'], optional: ['remote'] },
    forkSmartGit: { summary: 'Switch the root and initialized submodules using the configured branch rules.', required: ['branch'], optional: ['remote'] },
    forkResetDev: { summary: 'Reset to the requested branch and clean the listed untracked paths.', required: ['branch'], optional: ['remote'] },
    merge: { summary: 'Merge a branch, fast-forwarding when possible, committing a clean merge and preserving conflicts for resolution.', required: ['revision'], optional: ['message', 'includePointers'], notes: { revision: 'Full SHA of the commit to merge.' } },
    commitSelected: { summary: 'Stage and commit only whole selected files. Other staged files stay staged. Supports execute:true on the outer request.', required: ['paths', 'message'], optional: ['includePointers'], taskId: true },
    beginMerge: { summary: 'Start a merge and stop for review before committing.', required: ['revision'], notes: { revision: 'Full SHA of the commit to merge.' } },
    beginRebase: { summary: 'Replay linear local commits onto the pinned upstream. May stop at conflicts and never pushes.', required: ['revision'] },
    continueRebase: { summary: 'Resume a Git Desk rebase using the reviewed index, without skipping commits or pushing.', required: ['rebaseVersion'] },
    abortRebase: { summary: 'Abort a Git Desk rebase, discard the reviewed conflict resolutions and restore the original HEAD.', required: ['rebaseVersion'] },
    stageRebaseBinary: { summary: 'Stage one independently resolved and reviewed binary file during a Git Desk rebase.', required: ['rebaseVersion', 'paths'], paths: 1 },
    abortMerge: { summary: 'Abort a regular merge started by Git Desk.', required: ['mergeVersion'], notes: { mergeVersion: 'abortVersion from the merge query.' } },
    discardLines: { summary: 'Discard selected unstaged lines from the worktree without a backup.', required: ['lines'] },
    discardFiles: { summary: 'Reset selected files in the worktree to their staged contents.', required: ['paths'], paths: 50 },
    restoreFiles: { summary: 'Restore selected files in the worktree from a historical commit.', required: ['paths', 'revision'], paths: 50 },
    restoreStashFiles: { summary: 'Restore whole files to the worktree from a stash and keep the stash.', required: ['paths', 'stashRef', 'revision', 'stashPart'], paths: 50, notes: { revision: 'Full SHA of the stash commit matching stashRef.' } },
    stage: { summary: 'Stage selected files. Supports execute:true on the outer request.', required: ['paths'], optional: ['includePointers'], taskId: true },
    unstage: { summary: 'Unstage selected files.', required: ['paths'], optional: ['includePointers'] },
    stageLines: { summary: 'Stage selected lines.', required: ['lines'], taskId: true },
    unstageLines: { summary: 'Unstage selected lines.', required: ['lines'] },
    resolveConflict: { summary: 'Stage a reviewed conflict resolution or take an available side.', required: ['resolution'] },
    // The task guard reviews the entire index, including submodule pins.
    commit: { summary: 'Commit the full index. Explicitly allow any included submodule pointers.', required: ['message'], optional: ['includePointers'], taskId: true },
    amendCommit: { summary: 'Amend an unpushed HEAD with the entire index. Paths are not accepted.', required: ['revision', 'message'], optional: ['includePointers'], taskId: true, notes: { revision: 'Full SHA of the current HEAD.' } },
    finishMerge: { summary: 'Finish a regular merge after reviewing the entire index.', required: ['mergeVersion', 'message'], optional: ['includePointers'], notes: { mergeVersion: 'Use merge.version when canFinish is true.' } },
    addRemote: { summary: 'Add a remote.', required: ['remoteVersion', 'remote', 'url'] },
    setRemoteUrl: { summary: 'Change the fetch URL of a remote.', required: ['remoteVersion', 'remote', 'url'] },
    setRemotePushUrl: { summary: 'Set a separate push URL for a remote.', required: ['remoteVersion', 'remote', 'url'] },
    resetRemotePushUrl: { summary: 'Remove the separate push URL for a remote.', required: ['remoteVersion', 'remote'] },
    fetch: { summary: 'Fetch remote references for this repository without modifying local branches or files.', optional: ['remote'] },
    fetchAll: { summary: 'Fetch remote references for all initialized repositories.' },
    updateAll: { summary: 'Update all repositories in the Creator project. Diverged branches may be rebased. Does not push.' },
    push: { summary: 'Push the current branch. With an upstream, pin HEAD to fast-forward all outgoing commits. Without an upstream, preview initial publication.', optional: ['remote', 'revision'], notes: { revision: 'Full SHA of the current HEAD. The current remote tip must be an ancestor.' } },
    syncPush: { summary: 'Synchronize the current branch before pushing, only with explicit authorization. Local commits may be rebased.', optional: ['remote', 'includePointers'] },
    pull: { summary: 'Fast-forward from the upstream of the current branch.', optional: ['remote', 'includePointers', 'reopenPrefab'] },
    switch: { summary: 'Switch to an existing local branch.', required: ['branch'] },
    createBranch: { summary: 'Create and switch to a new branch, starting at HEAD unless a revision is given.', required: ['branch'], optional: ['revision'] },
    createBranchAt: { summary: 'Create a branch at a pinned commit without switching.', required: ['branch', 'revision'] },
    renameBranch: { summary: 'Rename an inactive local branch.', required: ['branch', 'revision', 'newBranch'], notes: { revision: 'Full current SHA of the local branch.' } },
    deleteBranch: { summary: 'Delete a fully merged, inactive local branch.', required: ['branch', 'revision'], notes: { revision: 'Full current SHA of the local branch.' } },
    setUpstream: { summary: 'Set the upstream of a local branch.', required: ['branch', 'revision', 'remoteBranch', 'upstreamRevision'], notes: { revision: 'Full current SHA of the local branch.' } },
    unsetUpstream: { summary: 'Remove the upstream of a local branch.', required: ['branch', 'revision'], notes: { revision: 'Full current SHA of the local branch.' } },
    checkoutRemote: { summary: 'Create and switch to a local branch from a remote-tracking reference.', required: ['branch', 'remoteBranch', 'revision'] },
    createTag: { summary: 'Create a local tag. Only annotated tags require and accept a message.', required: ['tag', 'tagKind', 'revision'], optional: ['message'] },
    deleteTag: { summary: 'Delete a local tag.', required: ['tag', 'tagObject'] },
    stashPush: { summary: 'Save current changes in a stash and remove them from the worktree.', optional: ['message', 'includeUntracked'] },
    stashSelected: { summary: 'Stash selected whole files, including paired assets and metadata.', required: ['paths'], optional: ['message', 'includeUntracked'] },
    stashApply: { summary: 'Apply a stash and keep it.', required: ['stashRef', 'revision'], optional: ['restoreIndex'], notes: { revision: 'Full SHA of the stash commit matching stashRef.' } },
    stashDrop: { summary: 'Delete a stash.', required: ['stashRef', 'revision'], notes: { revision: 'Full SHA of the stash commit matching stashRef.' } },
    syncSubmodules: { summary: 'Check out submodules at their parent pins, optionally limited to selected paths.', optional: ['paths'], paths: 50, notes: { paths: 'Submodule paths relative to this repository.' } },
    lfsFetch: { summary: 'Fetch LFS objects without replacing worktree files.', optional: ['remote', 'revision'] },
    cherryPick: { summary: 'Apply a commit to the worktree without staging or committing it. Review the result before committing selected files.', required: ['revision'], optional: ['mainline', 'includePointers'], notes: { mainline: 'Required only for a merge commit. Parent numbers start at 1.' } },
};

function loadTypeScript() {
    try { return require('typescript'); } catch (error) { throw new Error('Install the TypeScript dev dependency to generate the operation schema: ' + error.message); }
}

function readTypes(source = fs.readFileSync(TYPES, 'utf8')) {
    const ts = loadTypeScript();
    const file = ts.createSourceFile('types.ts', source, ts.ScriptTarget.Latest, true);
    const interfaces = new Map(), aliases = new Map();
    for (const statement of file.statements) {
        if (ts.isInterfaceDeclaration(statement)) interfaces.set(statement.name.text, statement);
        if (ts.isTypeAliasDeclaration(statement)) aliases.set(statement.name.text, statement);
    }
    const member = (owner, name) => {
        const declaration = interfaces.get(owner);
        const found = declaration && declaration.members.find(item => ts.isPropertySignature(item) && item.name.getText(file) === name);
        if (!found || !found.type) throw new Error(`Missing field in types.ts: ${owner}.${name}`);
        return found;
    };
    const literals = (node, where) => node.types.map(item => {
        if (!ts.isLiteralTypeNode(item) || !ts.isStringLiteral(item.literal)) throw new Error(`Expected a string literal union at ${where}: ${node.getText(file)}`);
        return item.literal.text;
    });
    const convert = (node, where) => {
        if (node.kind === ts.SyntaxKind.StringKeyword) return { type: 'string' };
        if (node.kind === ts.SyntaxKind.BooleanKeyword) return { type: 'boolean' };
        if (node.kind === ts.SyntaxKind.NumberKeyword) return { type: 'number' };
        if (ts.isUnionTypeNode(node)) return { type: 'string', enum: literals(node, where) };
        if (ts.isArrayTypeNode(node)) return { type: 'array', items: convert(node.elementType, where + '[]') };
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && aliases.has(node.typeName.text)) return convert(aliases.get(node.typeName.text).type, where);
        if (ts.isIndexedAccessTypeNode(node) && ts.isTypeReferenceNode(node.objectType) && ts.isLiteralTypeNode(node.indexType) && ts.isStringLiteral(node.indexType.literal)) {
            const owner = node.objectType.typeName.getText(file), name = node.indexType.literal.text;
            return convert(member(owner, name).type, owner + '.' + name);
        }
        if (ts.isTypeLiteralNode(node)) {
            const properties = {}, required = [];
            for (const item of node.members) {
                if (!ts.isPropertySignature(item) || !item.type) throw new Error('Unsupported object member at ' + where);
                const name = item.name.getText(file);
                properties[name] = convert(item.type, where + '.' + name);
                if (!item.questionToken) required.push(name);
            }
            return { type: 'object', properties, required, additionalProperties: false };
        }
        throw new Error(`Unsupported field type at ${where}: ${node.getText(file)}`);
    };
    const operation = interfaces.get('OperationRequest'), action = aliases.get('Action');
    if (!operation || !action || !ts.isUnionTypeNode(action.type)) throw new Error('Missing OperationRequest or Action union in types.ts');
    const fields = {}, optional = {};
    for (const item of operation.members) {
        if (!ts.isPropertySignature(item) || !item.type) throw new Error('OperationRequest only supports properties');
        const name = item.name.getText(file);
        fields[name] = convert(item.type, 'OperationRequest.' + name);
        optional[name] = !!item.questionToken;
    }
    return { actions: literals(action.type, 'Action'), fields, optional };
}

function limited(name, schema) {
    const result = JSON.parse(JSON.stringify(schema));
    const visit = (node, key) => {
        if (node.type === 'string' && !node.enum) Object.assign(node, { minLength: 1, maxLength: key === 'version' ? 256 : STRING_LIMIT }, key === 'message' ? LIMITS.message : {});
        if (name === 'resolution' && key === 'text') Object.assign(node, { minLength: 0, maxLength: 200000 });
        if (node.type === 'array' && node.items) visit(node.items, key === 'ids' ? 'id' : key);
        if (node.type === 'object' && node.properties) for (const [child, value] of Object.entries(node.properties)) visit(value, child);
    };
    visit(result, name);
    if (name === 'lines') Object.assign(result.properties.ids, { minItems: 1, maxItems: 15000 }, { items: { ...result.properties.ids.items, maxLength: 128 } });
    if (LIMITS[name]) Object.assign(result, LIMITS[name]);
    return result;
}

function buildOperationSchema(types = readTypes()) {
    const declared = new Set(Object.keys(ACTIONS));
    const missing = types.actions.filter(action => !declared.has(action)), extra = [...declared].filter(action => !types.actions.includes(action));
    if (missing.length || extra.length) throw new Error(`Action mismatch in types.ts. Missing ${missing.join(', ') || 'none'}; extra ${extra.join(', ') || 'none'}`);
    const usable = Object.keys(types.fields).filter(name => !EXCLUDED.has(name));
    if (!types.fields.version || types.optional.version || !types.fields.action || types.optional.action) throw new Error('OperationRequest must require both version and action');
    const used = new Set();
    const branches = types.actions.map(action => {
        const entry = ACTIONS[action], required = entry.required || [], optional = entry.optional || [];
        const properties = { action: { const: action }, version: { ...limited('version', types.fields.version), description: FIELD_NOTES.version } };
        for (const name of [...required, ...optional]) {
            if (!usable.includes(name) || name === 'version' || name === 'action') throw new Error(`${action} refers to an unavailable OperationRequest field ${name}`);
            used.add(name);
            const schema = limited(name, types.fields[name]);
            if (name === 'paths' && entry.paths) schema.maxItems = entry.paths;
            properties[name] = { ...schema, description: (entry.notes && entry.notes[name]) || FIELD_NOTES[name] };
        }
        const description = entry.summary + (entry.taskId ? ' The default strict policy requires taskId on the outer request. Other policies can create an implicit baseline.' : '');
        return { title: action, description, type: 'object', properties, required: ['action', 'version', ...required], additionalProperties: false };
    });
    const unused = usable.filter(name => !['version', 'action'].includes(name) && !used.has(name));
    if (unused.length) throw new Error('Unmapped OperationRequest fields: ' + unused.join(', ') + '. Update ACTIONS in scripts/generate-operation-schema.cjs');
    return {
        type: 'object',
        description: 'Use the branch for the selected action. Check capabilities.actions for availability. To inspect one branch run git-desk-mcp.py --project DIR schema git_desk_prepare --action NAME.',
        properties: { action: { type: 'string', enum: types.actions }, version: { type: 'string', description: FIELD_NOTES.version } },
        required: ['action', 'version'],
        oneOf: branches,
    };
}

function render(catalogue, schema) {
    const tool = catalogue.find(item => item.name === TOOL);
    if (!tool || !tool.inputSchema || !tool.inputSchema.properties || !tool.inputSchema.properties.operation) throw new Error('The tool catalogue is missing ' + TOOL + '.inputSchema.properties.operation');
    tool.inputSchema.properties.operation = schema;
    return JSON.stringify(catalogue, null, 2) + '\n';
}

function main(argv) {
    const check = argv.includes('--check');
    const current = fs.readFileSync(CATALOGUE, 'utf8');
    const next = render(JSON.parse(current), buildOperationSchema());
    if (current === next) return 0;
    if (check) { console.error('static/mcp-tools.core.json has a stale operation schema. Run node scripts/generate-operation-schema.cjs'); return 1; }
    // Replace atomically so a running catalogue watcher never reads a partial file.
    const temporary = CATALOGUE + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, next);
    fs.renameSync(temporary, CATALOGUE);
    console.log('Updated the operation schema in static/mcp-tools.core.json');
    return 0;
}

module.exports = { ACTIONS, EXCLUDED, readTypes, buildOperationSchema, render };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
