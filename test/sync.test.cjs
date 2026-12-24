const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cp = require('node:child_process');
const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

test('rule A: ordinary edits to a received note never ask; going back to the older version does', () => {
  const { api } = load();
  const received = '# Routines\n- [ ] 🫁 CPAP previous night?\n- [ ] Compliant?\n';
  // The exact edit that stopped the phone: reword and tick one line, tick the next.
  assert.equal(api.noteLoss(received, null, '# Routines\n- [x] 🫁 No CPAP previous night?\n- [x] Compliant?\n'), null);
  const older = 'heading\ncontext\n- [ ] shower\n', newer = 'heading\nFinished at 12:00\ncontext\n- [ ] shower\n';
  for (const current of [
    'heading\nFinished at 12:30\ncontext\n- [x] shower\n',   // reworded the arriving line
    'heading\nFinished at 12:00\n- [ ] shower\n',            // deleted a different line
    'context\nheading\nFinished at 12:00\n- [x] shower  \n', // moved, ticked, trailing spaces
    newer.replace(/\n/g, '\r\n'),
  ]) assert.equal(api.noteLoss(newer, older, current), null, JSON.stringify(current));
  for (const current of [
    older,                                          // exact older version
    'heading\ncontext\n- [x] shower\n',             // older version with a tick
    'heading\ncontext\n- [x] shower\nnew typing\n', // older version with new typing
  ]) {
    const loss = api.noteLoss(newer, older, current);
    assert.match(loss.reason, /older version/); assert.equal(JSON.stringify(loss.removed), JSON.stringify(['Finished at 12:00']));
  }
  // A received tick that is unticked here is a state change, not lost text.
  assert.equal(api.noteLoss('- [x] task\n', '- [ ] task\n', '- [ ] task\n'), null);
  const long = Array.from({ length: 24 }, (_, i) => `line ${i}`).join('\n');
  assert.match(api.noteLoss(long, null, 'line 0\nline 1\n').reason, /Most of this note/);
  assert.equal(api.noteLoss(long, null, long.replace(/line/g, 'entry')), null);
});

test('rule B: safe combinations need no choice', () => {
  const { api } = load();
  for (const [base, local, server, expected] of [
    ['- [ ] task\n', '- [x] task\n', '- [-] task\n', '- [x] task\n'],
    ['log\n', 'log\nphone line\n', 'log\nserver line\n', 'log\nserver line\nphone line\n'],
    ['a\nb\n', 'a  \nB\n', 'a\nb\n', 'a  \nB\n'],
    ['one\ntwo\n', 'ONE\ntwo\n', 'one\nTWO\n', 'ONE\nTWO\n'],
    ['- [ ] 🫁 CPAP?\n- [ ] ok\n', '- [x] 🫁 No CPAP?\n- [x] ok\n', '- [ ] 🫁 CPAP?\n- [x] ok\n', '- [x] 🫁 No CPAP?\n- [x] ok\n'],
  ]) {
    const merge = api.mergeNote(base, local, server);
    assert.equal(merge.clean, true, JSON.stringify({ base, local, server }));
    assert.equal(api.renderMerge(merge), expected);
  }
  assert.equal(api.mergeNote('old wording\n', 'phone wording\n', 'server wording\n').clean, false);
});

test('rule B: settings combine key by key and a same-key clash keeps the newer save', () => {
  const { api } = load();
  const base = '{\n  "a": 1,\n  "b": { "x": 1, "y": 1 },\n  "gone": true\n}\n';
  const local = '{\n  "a": 2,\n  "b": { "x": 5, "y": 1 },\n  "gone": true,\n  "phone": 1\n}\n';
  const server = '{\n  "a": 3,\n  "b": { "x": 1, "y": 9 },\n  "server": 1\n}\n';
  assert.equal(JSON.stringify(JSON.parse(api.mergeSettings(base, local, server, true))), JSON.stringify({ a: 3, b: { x: 5, y: 9 }, phone: 1, server: 1 }));
  assert.equal(JSON.stringify(JSON.parse(api.mergeSettings(base, local, server, false))), JSON.stringify({ a: 2, b: { x: 5, y: 9 }, phone: 1, server: 1 }));
  assert.ok(api.mergeSettings(base, local, server, true).endsWith('}\n'));
  assert.equal(api.mergeSettings(base, '{ broken', server, true), null);
});

test('conflict card: latched choices are reversible until batch confirmation', async () => {
  const { api, ui, buttons } = load();
  const base = 'top\ncontext\nold\ncontext two\nend\n';
  const local = 'LOCAL\ncontext\nleft\ncontext two\nend\n';
  const server = 'top\ncontext\nright\ncontext two\nSERVER\n';
  const entry = { path: 'notes/demo.md', fingerprint: 'reviewed', sides: { '1': { text: base }, '2': { text: local }, '3': { text: server } }, merge: api.mergeNote(base, local, server) };
  let resolved; const actions = [];
  const plugin = { review: [entry], async runAction(action, options) { actions.push(action); if (action === 'resolve-batch') { resolved = options.items[0]; this.review = []; } return true; }, async syncVault() { actions.push('sync'); } };
  const modal = new ui.ConflictReviewModal({}, plugin); await modal.render();
  const text = el => [el.textContent, ...el.children.flatMap(text)].join('\n');
  const shown = text(modal.contentEl);
  for (const expected of ['demo', 'Before', 'This computer', 'Server', 'old', 'left', 'right']) assert.ok(shown.includes(expected), expected);
  const tap = label => buttons.findLast(b => b.text === label).callback();
  await tap('Server');
  await tap('Keep both, one file');
  assert.equal(modal.rows[0].draft.content, 'LOCAL\ncontext\nright\nleft\ncontext two\nSERVER\n');
  await tap('Preview');
  await tap('Server');
  await tap('Done');
  assert.equal(actions.join(','), 'review');
  await modal.render();
  assert.equal(modal.rows[0].draft.choice, 'merged');
  await tap('Review');
  assert.equal(resolved, undefined);
  await tap('Submit');
  assert.equal(resolved.choice, 'merged');
  assert.equal(resolved.content, 'LOCAL\ncontext\nright\ncontext two\nSERVER\n');
  assert.equal(actions.join(','), 'review,review,resolve-batch,sync');
});

test('wizard keeps one file in view and waits for Submit after the last file', async () => {
  const { ui, api, buttons } = load();
  const base = 'a\nold\nb\nolder\nend', local = 'a\nnew\nb\nnewer\nend', server = 'a\none\nb\ntwo\nend';
  const review = ['One.md', 'Two.md'].map(path => ({ path, fingerprint: path, copyPath: path + '.copy',
    sides: { '1': { text: base }, '2': { text: local }, '3': { text: server } }, merge: api.mergeNote(base, local, server) }));
  let submitted;
  const plugin = { review, async runAction(action, options) {
    if (action === 'resolve-batch') submitted = options.items;
    return true;
  }, async syncVault() {} };
  const modal = new ui.ConflictReviewModal({}, plugin); await modal.render();
  const visible = el => [el.textContent, ...el.children.flatMap(visible)].join('\n');
  const click = label => {
    const button = buttons.findLast(b => b.text === label);
    assert.ok(button && !button.disabled, label); buttons.length = 0;
    return button.callback();
  };
  assert.doesNotMatch(visible(modal.contentEl), /Two.md/);
  assert.ok(buttons.find(b => b.text === 'Next').disabled);
  click('Next passage');
  assert.match(visible(modal.contentEl), /older/);
  click('Keep both, separate files'); click('Next');
  assert.match(visible(modal.contentEl), /Two.md/);
  assert.ok(!buttons.some(b => b.text === 'Submit'));
  click('Keep both, one file'); click('Back');
  assert.equal(modal.rows[0].draft.choice, 'both');
  click('Next'); click('Review');
  assert.equal(submitted, undefined);
  click('Edit'); click('This computer'); click('Review');
  await click('Submit');
  assert.equal(submitted[0].choice, 'both');
  assert.equal(submitted[1].choice, 'phone');
});

test('conflict card: a deleted note and an attachment each get a plain sentence and whole-file choices', async () => {
  const { ui, buttons } = load();
  const plugin = { review: [{ path: 'gone.md', fingerprint: 'f', sides: { '1': { text: 'a' }, '3': { text: 'b' } } }], async runAction() { return true; } };
  const modal = new ui.ConflictReviewModal({}, plugin); await modal.render();
  const text = el => [el.textContent, ...el.children.flatMap(text)].join('\n');
  assert.match(text(modal.contentEl), /Deleted on this computer/);
  assert.ok(buttons.some(b => b.text === 'This computer · Remove path') && buttons.some(b => b.text === 'Server'));
  assert.equal(buttons.filter(b => b.text.startsWith('Keep both,') && b.disabled).length, 2);
});

test('replacement UI shows what will be lost and does not restore before confirmation', async () => {
  const { api, ui, buttons } = load(); let restored = false;
  const plugin = { replacementPreview: { files: [{ path: 'demo.md', blocks: api.recoveryBlocks('- [x] task\nNew journal\n', '- [ ] task\n') }] },
    async runAction(action, options) { if (action === 'recover') { restored = true; assert.equal(options.confirmReplacement, true); } return true; } };
  const modal = new ui.IncomingReplacementModal({}, plugin, 'reviewed'); await modal.render();
  const flatten = el => [el.textContent, ...el.children.flatMap(flatten)].join('\n');
  assert.ok(flatten(modal.contentEl).includes('New journal'));
  assert.ok(flatten(modal.contentEl).includes('- [x] task'));
  assert.equal(restored, false);
  await buttons.find(b => b.text === 'Replace whole files').callback();
  assert.equal(restored, true);
});

test('three-way task merge preserves history, independent edits and task wording', () => {
  const { api } = load();
  const cases = [
    ['- [ ] task\n', '- [x] task\n', '- [ ] task\n', '- [x] task\n'],
    ['- [x] task\n', '- [ ] task\n', '- [x] task\n', '- [ ] task\n'],
    ['- [ ] task\n', '- [x] task\n', '- [ ] task today\n', '- [x] task today\n'],
    ['- [x] task\n', '- [ ] task\n', '- [x] task today\n', '- [ ] task today\n'],
    ['- [ ] a\n- [ ] b\n', '- [x] a\n- [ ] b\n', '- [ ] a\n- [x] b\n', '- [x] a\n- [x] b\n'],
    ['a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n', 'A\nb\nC\n'],
    ['a\nb\n', 'insert\na\nb\n', 'a\nb\nappend\n', 'insert\na\nb\nappend\n'],
    ['# 🧘\r\n- [ ] task\r\n', '# 🧘\r\n- [x] task\r\n', '# 🧘\r\n- [ ] task today\r\n', '# 🧘\n- [x] task today\n'],
  ];
  for (const [base, local, server, expected] of cases) {
    const merge = api.mergeNote(base, local, server);
    assert.equal(merge.clean, true, JSON.stringify({ base, local, server }));
    assert.equal(api.renderMerge(merge), expected);
    assert.equal(api.renderMerge(api.mergeNote(base, server, local)), expected);
  }
});

test('three-way ambiguous edits require choices and retain safe portions in the result', () => {
  const { api } = load();
  for (const [base, local, server] of [
    ['- [ ] task\n', '', '- [x] task\n'],
    ['- [ ] same\n- [ ] same\n', '- [x] same\n- [ ] same\n', '- [ ] renamed\n- [ ] same\n'],
    ['```\n- [ ] example\n```\n', '```\n- [x] example\n```\n', '```\n- [ ] renamed\n```\n'],
  ]) {
    const merge = api.mergeNote(base, local, server);
    assert.equal(merge.clean, false);
    assert.throws(() => api.renderMerge(merge), /every conflicting section/);
  }
  const merge = api.mergeNote('top\ncommon\nold\ncontext\nend\n', 'LOCAL\ncommon\nleft\ncontext\nend\n', 'top\ncommon\nright\ncontext\nSERVER\n');
  const choices = Object.fromEntries(merge.blocks.filter(b => b.conflict).map(b => [b.id, 'server']));
  assert.equal(api.renderMerge(merge, choices), 'LOCAL\ncommon\nright\ncontext\nSERVER\n');
});

test('Monday regression: five completions and appended journal entries sync without loss review', async t => {
  const f = fixture(t), peer = makePeer(f);
  const before = '# Core\n' + ['weight', 'practice one', 'practice two', 'reminder', 'shower'].map(x => `- [ ] ${x}\n`).join('');
  fs.writeFileSync(path.join(peer, 'monday.md'), before);
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Daily note'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, instance.feedback);
  const after = before.replaceAll('[ ]', '[x]') + '\n## Evening 18:45\nPractice finished.\n## Evening 19:26\nPersonal journal entry.\n';
  fs.writeFileSync(path.join(f.vault, 'monday.md'), after);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(f.git(f.remote, 'show', 'main:monday.md'), after.trim());
  fs.writeFileSync(path.join(f.vault, 'monday.md'), after.replace('[x] weight', '[ ] weight'));
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.ok(f.git(f.remote, 'show', 'main:monday.md').includes('[ ] weight'));
});

for (const action of ['sync', 'merge', 'helper']) test(`${action}: automatically combines task state and wording with both histories`, async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.vault, 'note.md'), '# Tasks\n- [ ] task\n');
  f.git(f.vault, 'add', '.'); f.git(f.vault, 'commit', '-m', 'Base'); f.git(f.vault, 'push');
  const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), '# Tasks\n- [ ] task today\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Wording'); f.git(peer, 'push');
  const server = f.git(peer, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.vault, 'note.md'), '# Tasks\n- [x] task\n');
  if (action === 'helper') {
    cp.execFileSync(process.execPath, [path.join(__dirname, '..', 'main.js'), '--sync', f.vault], {
      env: { ...process.env, HOME: f.dir, XDG_STATE_HOME: f.dir, LOCALAPPDATA: f.dir, GIT_CONFIG_GLOBAL: path.join(f.dir, 'empty.gitconfig') }, stdio: 'pipe',
    });
  } else {
    const { instance } = load({ home: f.dir, vault: f.vault });
    assert.equal(await instance.runAction(action), true, instance.feedback);
  }
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), '# Tasks\n- [x] task today\n');
  f.git(f.vault, 'merge-base', '--is-ancestor', server, 'HEAD');
  assert.equal(f.git(f.remote, 'show', 'main:note.md'), action === 'merge' ? '# Tasks\n- [ ] task today' : '# Tasks\n- [x] task today');
});

test('manual merge raises guided review; unresolved sections and stale review cannot be saved', async t => {
  const f = fixture(t), peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'server\n'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'local\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('merge'), false);
  assert.equal(instance.attention.kind, 'conflicts');
  await instance.runAction('review'); const entry = instance.review[0];
  assert.equal(entry.merge.clean, false);
  const options = { path: entry.path, fingerprint: entry.fingerprint, choice: 'merged' };
  assert.equal(await instance.runAction('resolve', options), false);
  options.choices = Object.fromEntries(entry.merge.blocks.filter(b => b.conflict).map(b => [b.id, 'both']));
  fs.appendFileSync(path.join(f.vault, 'note.md'), 'concurrent edit\n');
  assert.equal(await instance.runAction('resolve', options), false);
  assert.equal(f.git(f.remote, 'show', 'main:note.md'), 'server');
});

test('whole-file replacement previews newer content and rejects a stale confirmation', async t => {
  const f = fixture(t), peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'today.md'), '- [ ] shower\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Older'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault }); await instance.syncVault();
  fs.writeFileSync(path.join(peer, 'today.md'), 'Protected timestamp\n- [ ] shower\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push'); await instance.syncVault();
  fs.writeFileSync(path.join(f.vault, 'today.md'), '- [x] shower\nNew journal\n');
  assert.equal(await instance.syncVault(), false);
  const fingerprint = instance.attention.fingerprint;
  assert.equal(await instance.runAction('replacement-preview', { fingerprint }), true, instance.feedback);
  const text = instance.replacementPreview.files[0].blocks.flatMap(b => b.current).join('\n');
  assert.ok(text.includes('New journal'));
  assert.equal(await instance.runAction('recover', { fingerprint }), false);
  fs.appendFileSync(path.join(f.vault, 'today.md'), 'later\n');
  assert.equal(await instance.runAction('recover', { fingerprint, confirmReplacement: true }), false);
  assert.ok(fs.readFileSync(path.join(f.vault, 'today.md'), 'utf8').includes('later'));
});

for (const kind of ['add/add', 'modify/delete']) test(`rule C, ${kind}: a sync pauses until batch submission`, async t => {
  const f = fixture(t), peer = makePeer(f);
  const name = kind === 'add/add' ? 'new.md' : 'note.md';
  if (kind === 'add/add') {
    fs.writeFileSync(path.join(peer, 'new.md'), '# List\n- [ ] server task\n');
    fs.writeFileSync(path.join(f.vault, 'new.md'), '# List\n- [x] local task\n');
  } else {
    f.git(peer, 'rm', 'note.md');
    fs.writeFileSync(path.join(f.vault, 'note.md'), 'original\nLocal journal\n');
  }
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server change'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), false);
  assert.equal(instance.attention.kind, 'conflicts');
  assert.equal(await instance.runAction('review'), true);
  const entry = instance.review[0];
  assert.equal(entry.path, name);
  assert.equal(await instance.runAction('resolve-batch', { items: [{ ...entry, choice: 'server' }] }), true, instance.feedback);
  if (kind === 'add/add') assert.equal(fs.readFileSync(path.join(f.vault, name), 'utf8'), '# List\n- [ ] server task\n');
  else assert.equal(fs.existsSync(path.join(f.vault, name)), false);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  if (kind === 'add/add') assert.equal(f.git(f.remote, 'show', `main:${name}`), '# List\n- [ ] server task');
  else assert.throws(() => f.git(f.remote, 'show', `main:${name}`));
});

test('rule C: note text keeps both wordings exactly as the iPhone does', () => {
  const { api } = load();
  for (const [base, local, server, expected] of [
    ['old wording\n', 'phone wording\n', 'server wording\n', 'server wording\nphone wording\n'],
    // Only the clashing line of a passage is doubled.
    ['a\nb\nc\n', 'a1\nb\nc1\n', 'a2\nb\nc\n', 'a2\na1\nb\nc1\n'],
    // A passage rewritten to different lengths keeps each whole.
    ['top\nold\nend\n', 'top\np1\np2\nend\n', 'top\ns1\ns2\ns3\nend\n', 'top\ns1\ns2\ns3\np1\np2\nend\n'],
    // One device deleted the lines the other reworded: the rewording stays.
    ['top\nold\nend\n', 'top\nend\n', 'top\nnew\nend\n', 'top\nnew\nend\n'],
    // A clash beside a safe change: the safe one combines, the clash is doubled.
    ['# T\n- [ ] Stretch\n- [ ] Walk\n', '# T\n- [x] Stretch for 10 minutes\n- [ ] Walk\n', '# T\n- [ ] Stretch for 20 minutes\n- [x] Walk\n',
      '# T\n- [ ] Stretch for 20 minutes\n- [x] Stretch for 10 minutes\n- [x] Walk\n'],
  ]) {
    const merge = api.mergeNote(base, local, server);
    assert.equal(merge.clean, false, JSON.stringify({ base, local, server }));
    assert.equal(JSON.stringify(api.mergeKeepingBoth(merge)), JSON.stringify({ text: expected, keptBoth: 1 }));
  }
  assert.equal(JSON.stringify(api.createdKeepingBoth('a\nphone\n', 'a\nserver\n')), JSON.stringify({ text: 'a\nserver\nphone\n', keptBoth: 1 }));
  assert.equal(api.otherDevicePath('Docs/Scan.pdf', () => false), 'Docs/Scan (other device).pdf');
  assert.equal(api.otherDevicePath('Notes', name => name === 'Notes (other device)'), 'Notes (other device 2)');
  assert.equal(api.keptBothHeadline([{ path: 'a.md' }]), 'Kept both versions in 1 file');
  assert.equal(api.keptBothHeadline([{ path: 'a.md' }, { path: 'a.md' }, { path: 'b.png' }]), 'Kept both versions in 2 files');
});

test('rule C: an attachment changed on both devices keeps both real files', async t => {
  const f = fixture(t), peer = makePeer(f);
  f.git(f.vault, 'lfs', 'install', '--local'); f.git(f.vault, 'lfs', 'track', '*.bin');
  fs.writeFileSync(path.join(f.vault, 'scan.bin'), Buffer.alloc(4096, 1));
  const { instance, notices } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, notices.join('\n'));
  f.git(peer, 'lfs', 'install', '--local'); f.git(peer, 'pull');
  const theirs = Buffer.alloc(5000, 3), mine = Buffer.alloc(6000, 2);
  fs.writeFileSync(path.join(peer, 'scan.bin'), theirs);
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Peer scan'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'scan.bin'), mine);
  assert.equal(await instance.syncVault(), false);
  assert.equal(await instance.runAction('review'), true);
  const entry = instance.review[0];
  assert.equal(entry.copyPath, 'scan (Server).bin');
  assert.equal(await instance.runAction('resolve-batch', { items: [{ ...entry, choice: 'both' }] }), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  f.git(peer, 'pull');
  for (const dir of [peer, f.vault]) {
    assert.deepEqual(fs.readFileSync(path.join(dir, 'scan.bin')), mine);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'scan (Server).bin')), theirs);
  }
});

test('rule C: a file renamed two different ways still asks', async t => {
  const f = fixture(t), peer = makePeer(f);
  const body = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n') + '\n';
  fs.writeFileSync(path.join(f.vault, 'draft.md'), body);
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, instance.feedback);
  f.git(peer, 'pull'); f.git(peer, 'mv', 'draft.md', 'server-name.md'); f.git(peer, 'commit', '-m', 'Peer rename'); f.git(peer, 'push');
  const server = f.git(f.remote, 'rev-parse', 'main');
  fs.renameSync(path.join(f.vault, 'draft.md'), path.join(f.vault, 'computer-name.md'));
  assert.equal(await instance.syncVault(), false);
  assert.equal(instance.attention.kind, 'conflicts');
  assert.equal((instance.keptBoth || []).length, 0);
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
  assert.equal(await instance.runAction('review'), true);
  const items = instance.review.map(e => ({ ...e, choice: e.sides['2'] ? 'phone' : 'server' }));
  assert.equal(await instance.runAction('resolve-batch', { items }), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  for (const file of ['server-name.md', 'computer-name.md']) assert.equal(f.git(f.remote, 'show', 'main:' + file), body.trim());
});

test('rule C: a note edited after it was combined is left alone when one version is chosen', async t => {
  const f = fixture(t), peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'server\n'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'computer\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  const directory = path.join(f.vault, '.git', 'vault-sync');
  fs.mkdirSync(directory, { recursive: true });
  const combined = require('node:crypto').createHash('sha256').update('server\ncomputer\n').digest('hex');
  fs.writeFileSync(path.join(directory, 'recovery.json'), JSON.stringify({ keptBoth: [{ path: 'note.md', kind: 'lines', id: 'old', combined }] }));
  await instance.runAction('kept-both');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'server\ncomputer\nnewer thought\n');
  assert.equal(await instance.runAction('settle-kept-both', { id: instance.keptBoth[0].id, choice: 'phone' }), false);
  assert.match(instance.feedback, /has changed since it was combined/);
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), 'server\ncomputer\nnewer thought\n');
  assert.equal(instance.keptBoth.length, 0);
});

test('historical replacement rejects an edited file and retains binary whole-file recovery', async t => {
  const f = fixture(t); const original = f.git(f.vault, 'rev-parse', 'HEAD');
  const { instance } = load({ home: f.dir, vault: f.vault });
  await instance.runAction('whole-preview', { path: 'note.md', oid: original });
  const fingerprint = instance.recoveryPreview.fingerprint;
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'new journal\n');
  assert.equal(await instance.runAction('restore-history', { path: 'note.md', oid: original, fingerprint, confirmReplacement: true }), false);
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), 'new journal\n');
  fs.writeFileSync(path.join(f.vault, 'binary.dat'), Buffer.from([0, 1, 2]));
  f.git(f.vault, 'add', 'binary.dat'); f.git(f.vault, 'commit', '-m', 'Binary');
  const oid = f.git(f.vault, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.vault, 'binary.dat'), Buffer.from([0, 3, 4]));
  assert.equal(await instance.runAction('whole-preview', { path: 'binary.dat', oid }), true, instance.feedback);
  assert.equal(instance.recoveryPreview.blocks, null);
  assert.equal(await instance.runAction('restore-history', { path: 'binary.dat', oid, fingerprint: instance.recoveryPreview.fingerprint, confirmReplacement: true }), true, instance.feedback);
  assert.deepEqual(fs.readFileSync(path.join(f.vault, 'binary.dat')), Buffer.from([0, 1, 2]));
});

test('settings changed on both devices combine silently; a wording clash waits for review', async t => {
  const f = fixture(t), peer = makePeer(f);
  fs.mkdirSync(path.join(peer, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(peer, '.obsidian', 'app.json'), '{\n  "fontSize": 16,\n  "theme": "dark"\n}\n');
  fs.writeFileSync(path.join(peer, 'plan.md'), '# Plan\nMeet at 3pm\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Base'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, instance.feedback);
  fs.writeFileSync(path.join(peer, '.obsidian', 'app.json'), '{\n  "fontSize": 18,\n  "theme": "dark"\n}\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Peer settings'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, '.obsidian', 'app.json'), '{\n  "fontSize": 16,\n  "theme": "light",\n  "spell": true\n}\n');
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(instance.attention, null);
  assert.equal(JSON.stringify(JSON.parse(f.git(f.remote, 'show', 'main:.obsidian/app.json'))), JSON.stringify({ fontSize: 18, theme: 'light', spell: true }));
  f.git(peer, 'pull');
  fs.writeFileSync(path.join(peer, 'plan.md'), '# Plan\nMeet at 4pm\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Peer plan'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'plan.md'), '# Plan\nMeet at 5pm\n');
  assert.equal(await instance.runAction('sync', { automatic: true }), false);
  assert.equal(f.git(f.remote, 'show', 'main:plan.md'), '# Plan\nMeet at 4pm');
  assert.equal(await instance.runAction('review'), true);
  const entry = instance.review[0], block = entry.merge.blocks.find(b => b.conflict);
  assert.equal(block.lines.local, 2);
  const choices = { [block.id]: 'both' };
  const content = load().api.renderMerge(entry.merge, choices);
  assert.equal(content, '# Plan\nMeet at 4pm\nMeet at 5pm\n');
  assert.equal(await instance.runAction('resolve-batch', { items: [{ ...entry, choice: 'merged', choices, content }] }), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(f.git(f.remote, 'show', 'main:plan.md'), content.trim());
});

function load({ home, vault, platform = process.platform, mobile = false, execute } = {}) {
  const notices = [];
  const commands = [];
  const tabs = [];
  const buttons = [];
  const modals = [];
  class Element {
    children = []; attributes = {}; textContent = '';
    empty() { this.children = []; }
    addClass() {}
    setAttribute(key, value) { this.attributes[key] = value; }
    createEl(tag, options = {}) { const el = new Element(); el.tag = tag; el.attributes = options.attr || {}; el.textContent = options.text || ''; this.children.push(el); return el; }
    createDiv(options) { return this.createEl('div', options); }
  }
  class Modal {
    constructor() { this.contentEl = new Element(); modals.push(this); }
    setTitle() {}
    open() { this.onOpen(); }
    close() { this.onClose(); }
  }
  class PluginSettingTab { constructor() { this.containerEl = new Element(); } }
  class Setting {
    constructor(container) { this.settingEl = container; }
    setName() { return this; } setDesc() { return this; }
    addText(fn) { fn({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addToggle(fn) { fn({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addButton(fn) {
      const button = { setButtonText(text) { this.text = text; return this; }, setCta() { return this; }, setWarning() { return this; },
        onClick(callback) { this.callback = callback; return this; }, setDisabled(disabled) { this.disabled = disabled; return this; } };
      buttons.push(button); fn(button); return this;
    }
  }
  class Plugin { addCommand(c) { commands.push(c); } addRibbonIcon() {} addSettingTab(tab) { tabs.push(tab); } }
  class Notice {
    constructor(message) { notices.push(message); }
    setMessage(message) { notices.push(message); }
    hide() {}
  }
  const context = { module: { exports: {} }, URL, setTimeout, clearTimeout, process: { platform, pid: process.pid, kill: process.kill.bind(process),
    env: { ...process.env, LOCALAPPDATA: home, XDG_STATE_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home || os.tmpdir(), 'empty.gitconfig') } },
    require(name) {
      if (name === 'obsidian') return { Plugin, Notice, Modal, PluginSettingTab, Setting, Platform: { isMobile: mobile } };
      if (name === 'node:os') return { homedir: () => home };
      if (name === 'node:child_process' && execute) return { execFile: execute };
      return require(name);
    } };
  vm.runInNewContext(source, context);
  const instance = new context.module.exports();
  instance.app = { vault: { adapter: { getBasePath: () => vault } } };
  return { instance, notices, commands, tabs, buttons, modals, api: context.module.exports,
    ui: vm.runInNewContext('({ ConflictReviewModal, IncomingReplacementModal, HistoryRecoveryModal, DeletionReviewModal, ProtectedMergeModal })', context) };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-git-sync-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'empty.gitconfig');
  fs.writeFileSync(config, '');
  const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = path.join(dir, 'remote.git');
  const vault = path.join(dir, 'vault');
  git(dir, 'init', '--bare', '--initial-branch=main', remote);
  git(dir, 'clone', remote, vault);
  git(vault, 'config', 'user.name', 'Test');
  git(vault, 'config', 'user.email', 'test@example.invalid');
  git(vault, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(vault, 'note.md'), 'original\n');
  git(vault, 'add', '.');
  git(vault, 'commit', '-m', 'Initial');
  git(vault, 'push', '-u', 'origin', 'main');
  return { dir, vault, remote, git };
}

test('mobile never registers commands or starts Git', async () => {
  const { instance, commands } = load({ mobile: true });
  instance.onload();
  assert.equal(commands.length, 0);
  assert.equal(await instance.syncVault(), false);
});

test('commits local edits, merges independent remote edits, pushes and verifies', async (t) => {
  const { dir, vault, remote, git } = fixture(t);
  const peer = path.join(dir, 'peer');
  git(dir, 'clone', remote, peer);
  git(peer, 'config', 'user.name', 'Peer');
  git(peer, 'config', 'user.email', 'peer@example.invalid');
  fs.writeFileSync(path.join(peer, 'phone.md'), 'phone edit\n');
  git(peer, 'add', '.'); git(peer, 'commit', '-m', 'Phone'); git(peer, 'push');
  fs.writeFileSync(path.join(vault, 'desktop.md'), 'desktop edit\n');
  const { instance, notices } = load({ home: dir, vault });
  assert.equal(await instance.syncVault(), true, notices.join('\n'));
  assert.equal(git(vault, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'main'));
  assert.equal(fs.readFileSync(path.join(vault, 'phone.md'), 'utf8'), 'phone edit\n');
  assert.equal(git(vault, 'status', '--porcelain'), '');
});

test('LFS files upload and can be downloaded by an independent clone', async (t) => {
  const { dir, vault, remote, git } = fixture(t);
  git(vault, 'lfs', 'install', '--local');
  git(vault, 'lfs', 'track', '*.bin');
  const payload = Buffer.alloc(4096, 37);
  fs.writeFileSync(path.join(vault, 'attachment.bin'), payload);
  const { instance, notices } = load({ home: dir, vault });
  assert.equal(await instance.syncVault(), true, notices.join('\n'));
  assert.match(git(vault, 'show', 'HEAD:attachment.bin'), /^version https:\/\/git-lfs/);
  const receiver = path.join(dir, 'receiver');
  git(dir, 'clone', remote, receiver);
  git(receiver, 'lfs', 'install', '--local'); git(receiver, 'lfs', 'pull');
  assert.deepEqual(fs.readFileSync(path.join(receiver, 'attachment.bin')), payload);
});

test('unfinished pull blocks staging and leaves recovery intact', async (t) => {
  const { dir, vault, git } = fixture(t);
  const marker = path.join(vault, '.git', 'MERGE_AUTOSTASH');
  fs.writeFileSync(marker, `${git(vault, 'rev-parse', 'HEAD')}\n`);
  fs.writeFileSync(path.join(vault, 'new.md'), 'unsaved\n');
  const { instance, notices } = load({ home: dir, vault });
  assert.equal(await instance.syncVault(), false);
  assert.ok(notices.some(n => n.includes('unfinished operation')));
  assert.equal(git(vault, 'diff', '--cached', '--name-only'), '');
  assert.ok(fs.existsSync(marker));
});

test('another sync lock is preserved', async (t) => {
  const { dir, vault } = fixture(t);
  const lock = process.platform === 'darwin'
    ? path.join(dir, 'Library', 'Application Support', 'ObsidianVaultSync', 'sync.lock')
    : path.join(dir, 'ObsidianVaultSync', 'sync.lock');
  fs.mkdirSync(lock, { recursive: true });
  const { instance, notices } = load({ home: dir, vault });
  assert.equal(await instance.syncVault(), false);
  assert.ok(notices.some(n => n.includes('Another vault sync')));
  assert.ok(fs.existsSync(lock));
});

test('a clash in a merge started by hand remains unresolved and is never pushed', async (t) => {
  const { dir, vault, remote, git } = fixture(t);
  const peer = path.join(dir, 'peer');
  git(dir, 'clone', remote, peer);
  git(peer, 'config', 'user.name', 'Peer'); git(peer, 'config', 'user.email', 'peer@example.invalid');
  fs.writeFileSync(path.join(peer, 'note.md'), 'phone\n');
  git(peer, 'add', '.'); git(peer, 'commit', '-m', 'Phone'); git(peer, 'push');
  const serverHead = git(remote, 'rev-parse', 'main');
  fs.writeFileSync(path.join(vault, 'note.md'), 'desktop\n');
  const { instance } = load({ home: dir, vault });
  assert.equal(await instance.runAction('merge'), false);
  assert.equal(git(remote, 'rev-parse', 'main'), serverHead);
  assert.equal(git(vault, 'diff', '--name-only', '--diff-filter=U'), 'note.md');
  assert.equal(await instance.syncVault(), false);
  assert.equal(git(vault, 'diff', '--name-only', '--diff-filter=U'), 'note.md');
});

test('unreachable remote retains local checkpoint and releases the lock', async (t) => {
  const { dir, vault, git } = fixture(t);
  git(vault, 'remote', 'set-url', 'origin', path.join(dir, 'missing.git'));
  fs.writeFileSync(path.join(vault, 'offline.md'), 'preserve this edit\n');
  const { instance, notices } = load({ home: dir, vault });
  assert.equal(await instance.syncVault(), false);
  assert.equal(git(vault, 'show', 'HEAD:offline.md'), 'preserve this edit');
  assert.equal(git(vault, 'status', '--porcelain'), '');
  assert.ok(notices.some(n => n.includes('Getting remote changes stopped')));
  assert.equal(instance.syncing, false);
  assert.equal(await instance.syncVault(), false);
  assert.ok(!notices.some(n => n.includes('Another vault sync')));
});

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`${platform}: correct executable; staging failure stops before networking`, async (t) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vault-git-sync-route-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const calls = [];
    const execute = (file, args, options, callback) => {
      calls.push({ file, args, options });
      if (args[0] === 'add') return callback(Object.assign(new Error('stage failed'), { stderr: 'LFS upload filter failed' }));
      const output = args[0] === 'rev-parse' ? dir : args[0] === 'branch' ? 'main' : args.includes('remote.origin.url') ? 'https://example.invalid/vault.git' : '';
      callback(null, { stdout: output });
    };
    const { instance, notices } = load({ home: dir, vault: dir, platform, execute });
    assert.equal(await instance.syncVault(), false);
    assert.ok(notices.some(n => n.includes('LFS upload filter failed')));
    assert.ok(calls.some(c => c.args[0] === 'add'));
    assert.ok(!calls.some(c => ['pull', 'push'].includes(c.args[0])));
    assert.ok(calls.every(c => c.file === (platform === 'darwin' ? '/usr/bin/git' : platform === 'win32' ? 'git.exe' : 'git')));
    if (platform === 'darwin') assert.ok(calls[0].options.env.PATH.startsWith('/opt/homebrew/bin:/usr/local/bin:'));
  });
}

function makePeer({ dir, vault, remote, git }) {
  const peer = path.join(dir, 'peer');
  git(dir, 'clone', remote, peer);
  git(peer, 'config', 'user.name', 'Peer'); git(peer, 'config', 'user.email', 'peer@example.invalid');
  return peer;
}

test('manual local commit works without a remote and never uploads', async (t) => {
  const f = fixture(t);
  const server = f.git(f.remote, 'rev-parse', 'main');
  f.git(f.vault, 'remote', 'remove', 'origin');
  fs.writeFileSync(path.join(f.vault, 'offline.md'), 'offline work\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('commit'), true, instance.feedback);
  assert.match(instance.feedback, /Nothing uploaded/);
  assert.equal(f.git(f.vault, 'show', 'HEAD:offline.md'), 'offline work');
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
});

test('manual pull receives server commits without uploading or committing local edits', async (t) => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'server.md'), 'server work\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  const server = f.git(f.remote, 'rev-parse', 'main');
  const { instance } = load({ home: f.dir, vault: f.vault });
  fs.writeFileSync(path.join(f.vault, 'draft.md'), 'draft\n');
  const before = f.git(f.vault, 'rev-parse', 'HEAD');
  assert.equal(await instance.runAction('pull'), false);
  assert.equal(f.git(f.vault, 'rev-parse', 'HEAD'), before);
  fs.unlinkSync(path.join(f.vault, 'draft.md'));
  assert.equal(await instance.runAction('pull'), true, instance.feedback);
  assert.equal(f.git(f.vault, 'rev-parse', 'HEAD'), server);
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
});

test('manual merge saves both sides locally; push is a separate verified action', async (t) => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'server.md'), 'server work\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  const server = f.git(f.remote, 'rev-parse', 'main');
  fs.writeFileSync(path.join(f.vault, 'computer.md'), 'computer work\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('merge'), true, instance.feedback);
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
  assert.equal(fs.readFileSync(path.join(f.vault, 'server.md'), 'utf8'), 'server work\n');
  assert.equal(fs.readFileSync(path.join(f.vault, 'computer.md'), 'utf8'), 'computer work\n');
  assert.match(f.git(f.vault, 'for-each-ref', '--format=%(refname)', 'refs/vault-git-sync/checkpoints'), /checkpoints/);
  assert.equal(await instance.runAction('push'), true, instance.feedback);
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), f.git(f.vault, 'rev-parse', 'HEAD'));
});

for (const preference of ['ours', 'theirs']) {
  test(`force merge prefers ${preference}, preserves both histories and checkpoint, never uploads`, async (t) => {
    const f = fixture(t); const peer = makePeer(f);
    fs.writeFileSync(path.join(peer, 'note.md'), 'server choice\n');
    fs.writeFileSync(path.join(peer, 'server-only.md'), 'keep server\n');
    f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
    const server = f.git(f.remote, 'rev-parse', 'main');
    fs.writeFileSync(path.join(f.vault, 'note.md'), 'computer choice\n');
    fs.writeFileSync(path.join(f.vault, 'computer-only.md'), 'keep computer\n');
    const { instance } = load({ home: f.dir, vault: f.vault });
    assert.equal(await instance.runAction('force', { preference }), true, instance.feedback);
    assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), preference === 'ours' ? 'computer choice\n' : 'server choice\n');
    assert.ok(fs.existsSync(path.join(f.vault, 'server-only.md')));
    assert.ok(fs.existsSync(path.join(f.vault, 'computer-only.md')));
    assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
    f.git(f.vault, 'merge-base', '--is-ancestor', server, 'HEAD');
    const checkpoints = f.git(f.vault, 'for-each-ref', '--format=%(objectname)', 'refs/vault-git-sync/checkpoints').split('\n');
    assert.ok(checkpoints.some(checkpoint => f.git(f.vault, 'show', `${checkpoint}:note.md`) === 'computer choice'));
    assert.ok(checkpoints.includes(server), 'incoming parent stays recoverable');
    assert.equal(await instance.runAction('force', { preference: 'invalid' }), false);
  });
}

test('status recommends merging divergence without altering local files; push refuses newer server work', async (t) => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'server.md'), 'server\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'computer.md'), 'computer\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  await instance.runAction('commit');
  const before = f.git(f.vault, 'rev-parse', 'HEAD'); const server = f.git(f.remote, 'rev-parse', 'main');
  assert.equal(await instance.runAction('status'), true, instance.feedback);
  assert.match(instance.feedback, /1 saved commits to upload; 1 server commits to receive/);
  assert.match(instance.feedback, /combine computer and server/);
  assert.equal(await instance.runAction('push'), false);
  assert.equal(await instance.runAction('pull'), false);
  assert.equal(f.git(f.vault, 'rev-parse', 'HEAD'), before);
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
});

test('conflicts require resolution before finish; finishing creates only a local merge', async (t) => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'server\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  const server = f.git(f.remote, 'rev-parse', 'main');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'computer\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('merge'), false);
  assert.equal(await instance.runAction('finish'), false);
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'reviewed combined text\n');
  f.git(f.vault, 'add', 'note.md');
  assert.equal(await instance.runAction('finish'), true, instance.feedback);
  assert.equal(f.git(f.vault, 'status', '--porcelain'), '');
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
});

test('manual settings wire every action, show persistent feedback, and confirm force preferences', async () => {
  const { instance, tabs, buttons, modals } = load();
  instance.onload();
  tabs[0].display();
  const calls = [];
  instance.runAction = async (...args) => { calls.push(args); return true; };
  for (const [label, action] of [['Commit locally', 'commit'], ['Pull', 'pull'], ['Merge', 'merge'], ['Push', 'push'], ['Check status', 'status'], ['Finish merge', 'finish'], ['Sync now', 'sync']]) {
    await buttons.find(button => button.text === label).callback();
    assert.equal(calls.at(-1)[0], action);
  }
  const count = calls.length;
  buttons.find(button => button.text === 'Choose preference…').callback();
  assert.equal(calls.length, count, 'opening confirmation cannot merge');
  buttons.find(button => button.text === 'Merge — prefer server').callback();
  assert.equal(calls.at(-1)[0], 'force');
  assert.equal(calls.at(-1)[1].preference, 'theirs');
  instance.syncing = true;
  instance.report('Uploading changes…');
  assert.ok(buttons.slice(0, 8).every(button => button.disabled));
  assert.ok(tabs[0].containerEl.children.some(el => el.textContent === 'Uploading changes…'));
  tabs[0].hide();
  assert.equal(instance.listeners.size, 0);
  assert.equal(modals.length, 1);
});

function freshVault(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vault = path.join(dir, 'vault'); fs.mkdirSync(vault);
  const config = path.join(dir, 'empty.gitconfig'); fs.writeFileSync(config, '');
  const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config } }).trim();
  const remote = path.join(dir, 'remote.git'); git(dir, 'init', '--bare', '--initial-branch=main', remote);
  // HTTPS-shaped input exercises validation without contacting a real host.
  const url = 'https://setup.example.invalid/vault.git';
  git(dir, 'config', '--file', config, `url.${remote}.insteadOf`, url);
  fs.writeFileSync(path.join(vault, 'note.md'), 'Whole vault\n');
  const loaded = load({ home: dir, vault });
  const prepare = () => loaded.instance.runAction('prepare', { name: 'Setup Test', email: 'setup@example.invalid' });
  const upload = () => loaded.instance.runAction('upload', { expectedRemote: url, expectedBranch: 'main' });
  return { dir, vault, remote, url, git, ...loaded, prepare, upload };
}

test('fresh setup includes arbitrary files, hidden settings and case-insensitive LFS attachments; retries are stable', async t => {
  const f = freshVault(t);
  for (const name of ['image.PnG', 'photo.JPEG', 'document.pdf', 'custom.xyz', '.hidden', '.obsidian/plugins/demo/main.js', '.obsidian/plugins/demo/data.json', '.obsidian/themes/demo/theme.css', '.obsidian/workspace.json', '.trash/deleted.md', '.obsidian/cache/item']) {
    const file = path.join(f.vault, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `payload ${name}\n`);
  }
  fs.writeFileSync(path.join(f.vault, '.gitignore'), 'private.txt\n'); fs.writeFileSync(path.join(f.vault, 'private.txt'), 'ignored');
  fs.writeFileSync(path.join(f.vault, '.gitattributes'), '*.md text\n');
  assert.equal(await f.prepare(), true, f.instance.feedback);
  const tracked = f.git(f.vault, 'ls-files');
  for (const file of ['custom.xyz', '.hidden', '.obsidian/plugins/demo/data.json', '.obsidian/themes/demo/theme.css']) assert.ok(tracked.includes(file), file);
  for (const file of ['private.txt', 'workspace.json', '.trash/', '.obsidian/cache/']) assert.ok(!tracked.includes(file), file);
  for (const file of ['image.PnG', 'photo.JPEG', 'document.pdf']) assert.match(f.git(f.vault, 'show', `HEAD:${file}`), /^version https:\/\/git-lfs/);
  assert.match(f.git(f.vault, 'show', 'HEAD:custom.xyz'), /payload/);
  assert.match(fs.readFileSync(path.join(f.vault, '.gitattributes'), 'utf8'), /^\*\.md text\r?\n/);
  const attributes = fs.readFileSync(path.join(f.vault, '.gitattributes'), 'utf8');
  assert.ok(attributes.includes('*.PnG filter=lfs'));
  assert.ok(!attributes.includes('['), 'patterns remain compatible with VaultBridge wildcard matching');
  const head = f.git(f.vault, 'rev-parse', 'HEAD');
  assert.equal(await f.prepare(), true);
  assert.equal(f.git(f.vault, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git(f.vault, 'status', '--porcelain'), '');
  assert.equal(f.git(f.vault, 'config', '--local', 'filter.lfs.required'), 'true');
});

test('connect and first upload round-trip attachments and establish normal two-way sync', async t => {
  const f = freshVault(t);
  const payload = Buffer.alloc(8192, 41); fs.writeFileSync(path.join(f.vault, 'photo.png'), payload);
  assert.equal(await f.prepare(), true, f.instance.feedback);
  assert.equal(await f.instance.runAction('status'), true);
  assert.match(f.instance.feedback, /computer only/);
  assert.equal(await f.instance.runAction('connect', { url: f.url }), true, f.instance.feedback);
  assert.equal(await f.instance.runAction('push'), true);
  assert.match(f.instance.feedback, /remote is empty/);
  assert.equal(await f.upload(), true, f.instance.feedback);
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), f.git(f.vault, 'rev-parse', 'HEAD'));
  assert.equal(f.git(f.vault, 'config', 'branch.main.remote'), 'origin');
  const peer = path.join(f.dir, 'peer'); f.git(f.dir, 'clone', f.remote, peer); f.git(peer, 'lfs', 'install', '--local'); f.git(peer, 'lfs', 'pull');
  assert.ok(fs.readFileSync(path.join(peer, 'photo.png')).equals(payload), 'independent clone receives attachment bytes');
  f.git(peer, 'config', 'user.name', 'Peer'); f.git(peer, 'config', 'user.email', 'peer@example.invalid');
  fs.writeFileSync(path.join(peer, 'peer.md'), 'remote'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Peer'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'local.md'), 'local');
  assert.equal(await f.instance.syncVault(), true, f.instance.feedback);
  assert.equal(fs.readFileSync(path.join(f.vault, 'peer.md'), 'utf8'), 'remote');
});

test('missing identity and missing LFS stop before repository creation', async t => {
  const f = freshVault(t);
  assert.equal(await f.instance.runAction('prepare'), false);
  assert.match(f.instance.feedback, /name and email/);
  assert.equal(fs.existsSync(path.join(f.vault, '.git')), false);
  const execute = (file, args, opts, cb) => {
    if (args[0] === 'lfs') return cb(new Error('missing LFS'));
    cp.execFile(file, args, opts, (error, stdout, stderr) => { if (error) error.stderr = stderr; cb(error, { stdout }); });
  };
  const missing = load({ home: f.dir, vault: f.vault, execute });
  assert.equal(await missing.instance.runAction('prepare', { name: 'Test', email: 'test@example.invalid' }), false);
  assert.match(missing.instance.feedback, /Install Git LFS/);
  assert.equal(fs.existsSync(path.join(f.vault, '.git')), false);
});

test('setup refuses parent repositories and broken metadata', async t => {
  const f = freshVault(t); f.git(f.dir, 'init');
  assert.equal(await f.prepare(), false); assert.match(f.instance.feedback, /parent repository/);
  assert.equal(fs.existsSync(path.join(f.vault, '.git')), false);
  fs.writeFileSync(path.join(f.vault, '.git'), 'broken metadata');
  assert.equal(await f.prepare(), false);
  assert.equal(fs.readFileSync(path.join(f.vault, '.git'), 'utf8'), 'broken metadata');
});

test('remote validation, explicit replacement and destination review prevent unintended uploads', async t => {
  const f = freshVault(t); await f.prepare();
  for (const url of ['https://user:secret@example.invalid/vault', 'https://example.invalid/vault?token=secret', '--upload-pack=bad', 'file:///tmp/remote', 'http://example.invalid/vault']) {
    assert.equal(await f.instance.runAction('connect', { url }), false);
    assert.ok(!f.instance.feedback.includes('secret'));
  }
  assert.equal(await f.instance.runAction('connect', { url: f.url }), true);
  assert.equal(await f.instance.runAction('connect', { url: 'https://elsewhere.example.invalid/vault' }), false);
  assert.match(f.instance.feedback, /Replace remote/);
  assert.equal(await f.instance.runAction('upload', { expectedRemote: 'wrong', expectedBranch: 'main' }), false);
  assert.equal(f.git(f.remote, 'for-each-ref'), '');
});

test('unrelated and newly populated remotes are preserved', async t => {
  const f = freshVault(t); await f.prepare();
  assert.equal(await f.instance.runAction('connect', { url: f.url }), true);
  const peer = path.join(f.dir, 'peer'); f.git(f.dir, 'clone', f.remote, peer);
  f.git(peer, 'config', 'user.name', 'Peer'); f.git(peer, 'config', 'user.email', 'peer@example.invalid');
  fs.writeFileSync(path.join(peer, 'other.md'), 'unrelated'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Different history'); f.git(peer, 'push');
  const server = f.git(f.remote, 'rev-parse', 'main');
  assert.equal(await f.upload(), false); assert.match(f.instance.feedback, /contains history/);
  assert.equal(await f.instance.runAction('connect', { url: f.url }), false); assert.match(f.instance.feedback, /unrelated history/);
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), server);
});

test('setup retains custom hooks on failure and resumes after repair', async t => {
  const f = freshVault(t);
  f.git(f.vault, 'init', '--initial-branch=main'); f.git(f.vault, 'config', 'gitSyncDesktop.setupPending', 'true');
  const hook = path.join(f.vault, '.git/hooks/pre-push'); fs.writeFileSync(hook, '#!/bin/sh\necho custom\n');
  assert.equal(await f.prepare(), false); assert.match(fs.readFileSync(hook, 'utf8'), /custom/);
  fs.renameSync(hook, hook + '.preserved');
  assert.equal(await f.prepare(), true, f.instance.feedback);
  assert.match(fs.readFileSync(hook + '.preserved', 'utf8'), /custom/);
});

test('setup modal registers, previews whole vault coverage and cleans listeners on close', async t => {
  const f = freshVault(t); f.instance.onload();
  f.commands.find(c => c.id === 'setup-vault-sync').callback();
  const modal = f.modals[0]; clearTimeout(modal.timer); await modal.check();
  assert.ok(f.buttons.some(b => b.text === 'Set up this vault'));
  assert.ok(f.buttons.some(b => b.text === 'Review upload'));
  const texts = el => el.textContent + el.children.map(texts).join(' ');
  assert.match(texts(modal.contentEl), /every attachment type/);
  modal.close(); assert.equal(f.instance.listeners.size, 0);
});

test('separate push destinations remain unchanged and block setup uploads', async t => {
  const f = freshVault(t); await f.prepare();
  await f.instance.runAction('connect', { url: f.url });
  f.git(f.vault, 'config', 'remote.origin.pushurl', 'https://different.example.invalid/vault.git');
  assert.equal(await f.upload(), false); assert.match(f.instance.feedback, /separate push destination/);
  assert.equal(await f.instance.runAction('connect', { url: f.url, replace: true }), false);
  assert.equal(f.git(f.vault, 'config', 'remote.origin.pushurl'), 'https://different.example.invalid/vault.git');
  assert.equal(f.git(f.remote, 'for-each-ref'), '');
});

test('existing repositories preserve author identity, rules and history during preparation', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.vault, '.gitattributes'), '*.pdf -filter\n');
  const head = f.git(f.vault, 'rev-parse', 'HEAD');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('prepare', { name: 'Different', email: 'different@example.invalid' }), true);
  assert.equal(f.git(f.vault, 'config', 'user.name'), 'Test');
  assert.equal(f.git(f.vault, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(path.join(f.vault, '.gitattributes'), 'utf8'), '*.pdf -filter\n');
  assert.equal(fs.existsSync(path.join(f.vault, '.gitignore')), false);
});

test('guided settings choice preserves incoming notes through finish and a second sync', async t => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'server\n');
  fs.writeFileSync(path.join(peer, 'today.md'), 'journal entry\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'phone\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('merge'), false);
  assert.equal(instance.attention.kind, 'conflicts');
  assert.equal(await instance.runAction('review'), true);
  const entry = instance.review[0];
  assert.equal(await instance.runAction('resolve', { path: entry.path, fingerprint: entry.fingerprint, choice: 'server' }), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(fs.readFileSync(path.join(f.vault, 'today.md'), 'utf8'), 'journal entry\n');
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(f.git(f.remote, 'show', 'main:today.md'), 'journal entry');
  assert.equal(instance.outcome.kind, 'complete');
});

test('review refuses a stale choice when an editor changes a conflicting file', async t => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'server\n'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'phone\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  await instance.runAction('merge'); await instance.runAction('review'); const entry = instance.review[0];
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'new work while reviewing\n');
  assert.equal(await instance.runAction('resolve', { path: entry.path, fingerprint: entry.fingerprint, choice: 'server' }), false);
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), 'new work while reviewing\n');
});

test('unexpected loss of a received note is blocked and restored', async t => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'today.md'), 'keep me\n'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, 'A no-op sync must retain incoming protection');
  fs.unlinkSync(path.join(f.vault, 'today.md'));
  assert.equal(await instance.syncVault(), false);
  assert.equal(instance.attention.kind, 'deletions');
  assert.equal(f.git(f.remote, 'show', 'main:today.md'), 'keep me');
  const fingerprint = instance.attention.fingerprint;
  assert.equal(await instance.runAction('recover'), false, 'Whole replacement requires explicit confirmation');
  assert.equal(await instance.runAction('replacement-preview', { fingerprint }), true, instance.feedback);
  assert.equal(await instance.runAction('recover', { fingerprint, confirmReplacement: true }), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(fs.readFileSync(path.join(f.vault, 'today.md'), 'utf8'), 'keep me\n');
  fs.unlinkSync(path.join(f.vault, 'today.md'));
  assert.equal(await instance.syncVault(), false);
  assert.equal(await instance.runAction('approve-deletions', { fingerprint: instance.attention.fingerprint }), true);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, 'An explicitly approved deletion must not ask again');
});

test('large deletion review authorizes only the reviewed changes', async t => {
  const f = fixture(t);
  for (let n = 0; n < 6; n++) fs.writeFileSync(path.join(f.vault, `note-${n}.md`), 'saved\n');
  const { instance } = load({ home: f.dir, vault: f.vault }); await instance.syncVault();
  for (let n = 0; n < 5; n++) fs.unlinkSync(path.join(f.vault, `note-${n}.md`));
  assert.equal(await instance.syncVault(), false);
  const review = instance.attention;
  fs.unlinkSync(path.join(f.vault, 'note-5.md'));
  assert.equal(await instance.runAction('approve-deletions', { fingerprint: review.fingerprint }), false);
  await instance.syncVault();
  assert.equal(await instance.runAction('approve-deletions', { fingerprint: instance.attention.fingerprint }), true);
  assert.equal(await instance.syncVault(), true, instance.feedback);
});

test('command-line helper uses the same runtime without Obsidian', async t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.vault, 'helper.md'), 'background\n');
  const result = cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'main.js'), '--sync', f.vault], {
    env: { ...process.env, HOME: f.dir, XDG_STATE_HOME: f.dir, LOCALAPPDATA: f.dir }, encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.git(f.remote, 'show', 'main:helper.md'), 'background');
  assert.equal(JSON.parse(result.stdout).kind, 'complete');
});

test('an abandoned owner lock is recovered but a live Git child is never displaced', async t => {
  const f = fixture(t);
  const state = process.platform === 'darwin' ? path.join(f.dir, 'Library', 'Application Support', 'ObsidianVaultSync') : path.join(f.dir, 'ObsidianVaultSync');
  const lock = path.join(state, 'sync.lock'); fs.mkdirSync(lock, { recursive: true });
  // A process that has exited gives a real, provably inactive PID.
  const exited = cp.spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: exited.pid, childPID: process.pid }));
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), false);
  assert.ok(fs.existsSync(lock));
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: exited.pid }));
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(fs.existsSync(lock), false);
});

test('file history recovery restores selected bytes and protects current edits without uploading', async t => {
  const f = fixture(t); const original = f.git(f.vault, 'rev-parse', 'HEAD');
  const { instance } = load({ home: f.dir, vault: f.vault });
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'new work to protect\n');
  assert.equal(await instance.runAction('history'), true);
  assert.ok(instance.history.some(item => item.oid === original));
  assert.equal(await instance.runAction('history-files', { oid: original }), true);
  assert.ok(instance.historyFiles.some(item => item.path === 'note.md'));
  assert.equal(await instance.runAction('whole-preview', { oid: original, path: 'note.md' }), true, instance.feedback);
  assert.equal(await instance.runAction('restore-history', { oid: original, path: 'note.md', fingerprint: instance.recoveryPreview.fingerprint, confirmReplacement: true }), true, instance.feedback);
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), 'original\n');
  const copies = path.join(f.vault, '.git', 'vault-sync', 'copies');
  assert.ok(fs.readdirSync(copies).some(folder => fs.readFileSync(path.join(copies, folder, 'content'), 'utf8') === 'new work to protect\n'));
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), original);
});


test('protection survives unrelated syncs, additive commits and restart; partial text loss needs exact approval', async t => {
  const f = fixture(t); const peer = makePeer(f);
  let { instance } = load({ home: f.dir, vault: f.vault });
  fs.writeFileSync(path.join(peer, 'note.md'), 'original\nFinished practices at 12:00\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Practice time'); f.git(peer, 'push');
  assert.equal(await instance.syncVault(), true, instance.feedback);
  fs.writeFileSync(path.join(peer, 'unrelated.md'), 'another note\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Unrelated'); f.git(peer, 'push');
  assert.equal(await instance.syncVault(), true, instance.feedback);
  ({ instance } = load({ home: f.dir, vault: f.vault }));
  // The older version comes back with new typing on top: a stale overwrite.
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'original\nNew checkbox completed\n');
  assert.equal(await instance.syncVault(), false);
  assert.ok(instance.attention.details[0].removed.includes('Finished practices at 12:00'));
  assert.ok(f.git(f.remote, 'show', 'main:note.md').includes('12:00'));
  const old = instance.attention.fingerprint;
  fs.writeFileSync(path.join(f.vault, 'other.md'), 'staged change\n'); f.git(f.vault, 'add', 'other.md');
  assert.equal(await instance.runAction('approve-deletions', { fingerprint: old }), false, 'Index changes invalidate approval');
  await instance.syncVault();
  assert.equal(await instance.runAction('approve-deletions', { fingerprint: instance.attention.fingerprint }), true);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, 'Approved loss is not requested again');
  fs.unlinkSync(path.join(f.vault, 'unrelated.md'));
  assert.equal(await instance.syncVault(), false, 'Other files remain protected');
});

test('staged text loss is detected even when the working file retains the timestamp', async t => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'original\nTimestamp 12:00\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Time'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault }); await instance.syncVault();
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'original\n'); f.git(f.vault, 'add', 'note.md');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'original\nTimestamp 12:00\n');
  assert.equal(await instance.syncVault(), false);
  assert.equal(instance.attention.kind, 'deletions');
});

test('selective recovery restores a timestamp while retaining newer checkboxes and rejects stale previews', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'header\nTime 12:00\ncontext\n- [ ] shower\n');
  f.git(f.vault, 'add', '.'); f.git(f.vault, 'commit', '-m', 'Time recorded');
  const oid = f.git(f.vault, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'header\ncontext\n- [x] shower\n');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('recovery-notes'), true);
  assert.ok(instance.recoveryNotes.includes('note.md'));
  assert.equal(await instance.runAction('note-history', { path: 'note.md' }), true);
  assert.ok(instance.history.some(x => x.oid === oid));
  assert.equal(await instance.runAction('recovery-preview', { path: 'note.md', oid }), true);
  const preview = instance.recoveryPreview;
  const selected = preview.blocks.filter(b => b.historical.includes('Time 12:00')).map(b => b.id);
  fs.appendFileSync(path.join(f.vault, 'note.md'), 'new edit\n');
  assert.equal(await instance.runAction('restore-selection', { path: 'note.md', oid, fingerprint: preview.fingerprint, selected }), false);
  await instance.runAction('recovery-preview', { path: 'note.md', oid });
  const fresh = instance.recoveryPreview;
  assert.equal(await instance.runAction('restore-selection', { path: 'note.md', oid, fingerprint: fresh.fingerprint,
    selected: fresh.blocks.filter(b => b.historical.includes('Time 12:00')).map(b => b.id) }), true, instance.feedback);
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), 'header\nTime 12:00\ncontext\n- [x] shower\nnew edit\n');
  assert.equal(f.git(f.remote, 'show', 'main:note.md'), 'original', 'Recovery never uploads');
  assert.equal(await instance.runAction('commit'), true, instance.feedback);
  await instance.runAction('note-history', { path: 'note.md' });
  const copy = instance.history.find(x => x.oid.startsWith('copy:')); assert.ok(copy);
  assert.equal(await instance.runAction('recovery-preview', { path: 'note.md', oid: copy.oid }), true);
  assert.ok(instance.recoveryPreview.blocks.some(b => b.historical.includes('new edit')));
});

test('strict text protection handles repeated lines, Unicode, reordering, CRLF and final newlines', () => {
  const { api } = load();
  for (const [current, old] of [['a\na\n🧘\nend', 'a\n🧘\ntime\na\nend\n'], ['', 'text'], ['text', '']]) {
    const blocks = api.recoveryBlocks(current, old);
    assert.equal(api.renderRecovery(blocks, new Set()), current);
    assert.equal(api.renderRecovery(blocks, new Set(blocks.filter(b => !b.shared).map(b => b.id))), old);
  }
});

test('verification timestamp survives offline saves without claiming a fresh check', async t => {
  const f = fixture(t); let { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true);
  const verifiedAt = instance.verifiedAt; assert.ok(verifiedAt);
  ({ instance } = load({ home: f.dir, vault: f.vault }));
  f.git(f.vault, 'remote', 'set-url', 'origin', path.join(f.dir, 'offline.git'));
  fs.appendFileSync(path.join(f.vault, 'note.md'), 'offline edit\n');
  assert.equal(await instance.syncVault(), false);
  assert.equal(instance.verifiedAt, verifiedAt);
  assert.ok(instance.savedAt >= verifiedAt);
  assert.equal(instance.outcome.kind, 'local');
});


test('invalid protected Markdown requires review and renamed notes cannot silently drop protection', async t => {
  const f = fixture(t); const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'received text\n'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Received'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault }); await instance.syncVault();
  fs.writeFileSync(path.join(f.vault, 'note.md'), Buffer.from([0xff]));
  assert.equal(await instance.syncVault(), false); assert.match(instance.attention.details[0].reason, /could not be read safely/);
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'received text\n');
  f.git(f.vault, 'mv', 'note.md', 'renamed.md');
  assert.equal(await instance.syncVault(), false);
  assert.ok(instance.attention.paths.includes('note.md'));
  assert.equal(fs.readFileSync(path.join(f.vault, 'renamed.md'), 'utf8'), 'received text\n');
});


test('local save time precedes slow networking and no-op sync does not advance it', async t => {
  const f = fixture(t); let networkStarted = 0;
  const execute = (file, args, options, callback) => {
    if (args[0] === 'ls-remote' && !networkStarted) networkStarted = Date.now();
    return cp.execFile(file, args, options, (error, stdout, stderr) => {
      const finish = () => callback(error, { stdout, stderr });
      if (args[0] === 'ls-remote') setTimeout(finish, 30); else finish();
    });
  };
  const { instance } = load({ home: f.dir, vault: f.vault, execute });
  fs.appendFileSync(path.join(f.vault, 'note.md'), 'new local work\n');
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.ok(instance.savedAt <= networkStarted, 'Local save must be recorded before network work');
  const savedAt = instance.savedAt;
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(instance.savedAt, savedAt);
});


test('unexpected-change review shows both versions and explicit actions before any mutation', async () => {
  const { api, ui, buttons } = load(); const actions = [];
  const current = '- [x] supplies (ordered; arriving tomorrow)\n';
  const saved = '- [x] supplies\n';
  const plugin = { attention: { fingerprint: 'reviewed' }, replacementPreview: { files: [{ path: 'daily.md', blocks: api.recoveryBlocks(current, saved), currentBytes: current.length, replacementBytes: saved.length }] },
    async runAction(action) { actions.push(action); return true; }, async syncVault() { actions.push('sync'); } };
  const modal = new ui.DeletionReviewModal({}, plugin); await modal.render();
  const text = el => [el.textContent, ...el.children.flatMap(text)].join('\n');
  assert.match(text(modal.contentEl), /From your other device/);
  assert.match(text(modal.contentEl), /On this computer now/);
  assert.match(text(modal.contentEl), /ordered; arriving tomorrow/);
  assert.ok(buttons.some(b => b.text === 'Merge versions…'));
  assert.ok(!buttons.some(b => b.text === 'Apply these changes'));
  assert.deepEqual(actions, ['replacement-preview']);
  assert.ok(buttons.some(b => b.text === 'Bring back the other device’s version…'));
  await buttons.find(b => b.text === 'Keep what’s on this computer').callback();
  assert.deepEqual(actions, ['replacement-preview', 'approve-deletions', 'sync']);
});

test('kept-both review names each file, says what happened, and every button is one explicit choice', async () => {
  const { api, buttons } = load(); const actions = [];
  const plugin = { keptBoth: [
    { id: 'a', path: 'Plans/Trip.md', kind: 'lines', passages: 1 },
    { id: 'b', path: 'Old.md', kind: 'editedOverDelete', deletedHere: true },
    { id: 'c', path: 'Scans/Scan.pdf', kind: 'file', otherPath: 'Scans/Scan (other device).pdf' },
  ], feedback: '', async runAction(action, options) { actions.push([action, options.id, options.choice]); this.keptBoth = this.keptBoth.filter(x => x.id !== options.id); return true; } };
  const modal = new api.KeptBothModal({}, plugin); modal.open(); await modal.ready;
  const text = el => [el.textContent, ...el.children.flatMap(text)].join('\n');
  assert.match(text(modal.contentEl), /both versions were kept and syncing carried on/);
  assert.match(api.keptBothSummary(plugin.keptBoth[0]), /Both wordings are in the note, the other device’s first/);
  assert.match(api.keptBothSummary(plugin.keptBoth[1]), /You deleted this note on this computer.*The edited note was kept/);
  assert.match(api.keptBothSummary(plugin.keptBoth[2]), /saved beside it as “Scan \(other device\)\.pdf”/);
  assert.deepEqual(buttons.map(b => b.text), ['Keep both', 'Use this computer’s only', 'Use the other device’s only',
    'Keep the note', 'Delete it after all', 'Keep both', 'Use this computer’s only', 'Use the other device’s only', 'Done']);
  // Deleting after all means siding with the device that deleted it.
  await buttons.find(b => b.text === 'Delete it after all').callback();
  await buttons.find(b => b.text === 'Use the other device’s only').callback();
  assert.deepEqual(actions, [['kept-both', undefined, undefined], ['settle-kept-both', 'b', 'phone'], ['settle-kept-both', 'a', 'other']]);
});

test('background helper reports conflicts without file names, repeated runs never auto-submit', async t => {
  const f = fixture(t), peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'server\n'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'computer\n');
  for (let n = 0; n < 2; n++) {
    const { instance } = load({ home: f.dir, vault: f.vault });
    assert.equal(await instance.runAction('sync', { automatic: true }), false);
    const record = JSON.parse(fs.readFileSync(instance.statusFile, 'utf8'));
    assert.equal(record.attention, 'conflicts'); assert.equal(record.count, 1);
    assert.ok(!/note\.md/.test(JSON.stringify(record)));
    assert.equal(f.git(f.remote, 'show', 'main:note.md'), 'server');
  }
});

test('batch checks every file and copy destination before any resolution', async t => {
  const f = fixture(t), peer = makePeer(f);
  for (const name of ['note.md','two.md','three.md']) {
    fs.writeFileSync(path.join(peer, name), 'server\n');
    fs.writeFileSync(path.join(f.vault, name), 'computer\n');
  }
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), false);
  const review = async () => {
    assert.equal(await instance.runAction('review'), true);
    return instance.review.map((e,i) => ({ ...e, choice: ['server','phone','both'][i] }));
  };
  let items = await review();
  fs.writeFileSync(path.join(f.vault, items[2].copyPath), 'occupied');
  assert.equal(await instance.runAction('resolve-batch', { items }), false);
  assert.equal(f.git(f.vault, 'diff', '--name-only', '--diff-filter=U').split('\n').length, 3);
  items = await review();
  assert.match(items[2].copyPath, /Server 2/);
  fs.appendFileSync(path.join(f.vault, items[1].path), 'newer');
  assert.equal(await instance.runAction('resolve-batch', { items }), false);
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), 'computer\n');
  items = await review();
  assert.equal(await instance.runAction('resolve-batch', { items }), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(f.git(f.remote, 'show', 'main:note.md'), 'server');
  assert.equal(f.git(f.remote, 'show', 'main:' + items[2].copyPath), 'server');
  assert.equal(f.git(f.remote, 'show', 'main:' + items[2].path), 'computer');
});

test('protected merge shows the exact final note and requires every passage choice', async () => {
  const { api, ui, buttons } = load(); let result;
  const current = 'heading\nnew wording\ncontext\nnew ending\n';
  const saved = 'heading\nold wording\ncontext\nold ending\n';
  const plugin = { async runAction(action, options) { result = { action, ...options }; return true; }, async syncVault() {} };
  const modal = new ui.ProtectedMergeModal({}, plugin, 'reviewed', { path: 'note.md', blocks: api.recoveryBlocks(current, saved) }); modal.onOpen();
  const flatten = el => [el, ...el.children.flatMap(flatten)];
  const input = flatten(modal.contentEl).find(el => el.tag === 'textarea');
  const save = buttons.find(b => b.text === 'Save this merged note and sync');
  assert.equal(save.disabled, true); assert.equal(result, undefined);
  await buttons.filter(b => b.text === 'Keep my current text')[0].callback();
  assert.equal(save.disabled, true);
  await buttons.filter(b => b.text === 'Keep my current text')[1].callback();
  assert.equal(save.disabled, false); assert.equal(input.value, current);
  await save.callback();
  assert.equal(result.action, 'merge-protected'); assert.equal(result.content, current);
});

test('protected merge preserves reviewed wording, backs up current bytes and rejects stale review', async t => {
  const f = fixture(t), peer = makePeer(f);
  const saved = '# Today\n- [x] supplies\n';
  fs.writeFileSync(path.join(peer, 'daily.md'), '# Today\n- [x] groceries (ordered; arriving tomorrow)\n'); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Older note'); f.git(peer, 'push');
  const { instance, api } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, instance.feedback);
  fs.writeFileSync(path.join(peer, 'daily.md'), saved); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Saved note'); f.git(peer, 'push');
  assert.equal(await instance.syncVault(), true, instance.feedback);
  const current = '# Today\n- [x] groceries (ordered; arriving tomorrow)\n';
  fs.writeFileSync(path.join(f.vault, 'daily.md'), current);
  assert.equal(await instance.syncVault(), false);
  const fingerprint = instance.attention.fingerprint;
  assert.equal(await instance.runAction('replacement-preview', { fingerprint }), true);
  const blocks = instance.replacementPreview.files[0].blocks;
  const choices = Object.fromEntries(blocks.filter(b => !b.shared).map(b => [b.id, 'current']));
  assert.equal(api.renderProtectedMerge(blocks, choices), current);
  const options = { fingerprint, path: 'daily.md', choices, content: current };
  assert.equal(await instance.runAction('merge-protected', { ...options, choices: {} }), false);
  assert.equal(fs.readFileSync(path.join(f.vault, 'daily.md'), 'utf8'), current);
  fs.writeFileSync(path.join(f.vault, 'daily.md'), current + 'Newer writing\n');
  assert.equal(await instance.runAction('merge-protected', options), false);
  assert.equal(fs.readFileSync(path.join(f.vault, 'daily.md'), 'utf8'), current + 'Newer writing\n');
  await instance.syncVault(); options.fingerprint = instance.attention.fingerprint;
  await instance.runAction('replacement-preview', { fingerprint: options.fingerprint });
  options.choices = Object.fromEntries(instance.replacementPreview.files[0].blocks.filter(b => !b.shared).map(b => [b.id, 'current']));
  options.content = current + 'Newer writing\n';
  assert.equal(await instance.runAction('merge-protected', options), true, instance.feedback);
  const copies = path.join(f.vault, '.git', 'vault-sync', 'copies');
  assert.ok(fs.readdirSync(copies).some(name => fs.readFileSync(path.join(copies, name, 'content'), 'utf8') === options.content));
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(f.git(f.remote, 'show', 'main:daily.md'), options.content.trim());
  assert.equal(await instance.syncVault(), true, 'Reviewed content should not trigger the warning again');
});


for (const action of ['sync', 'merge', 'helper']) test(`${action}: additive edits to received text save without review`, async t => {
  const f = fixture(t), peer = makePeer(f);
  const saved = '# Core\n- [ ] supplies, water\nJournal: practice.\n';
  fs.writeFileSync(path.join(peer, 'daily.md'), saved); f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Incoming daily note'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, instance.feedback);
  const current = '# Core\n- [x] supplies (ordered; arriving tomorrow), water\nJournal: gentle practice (done).\nNew paragraph.\n';
  fs.writeFileSync(path.join(f.vault, 'daily.md'), current);
  if (action === 'helper') cp.execFileSync(process.execPath, [path.join(__dirname, '..', 'main.js'), '--sync', f.vault], {
    env: { ...process.env, HOME: f.dir, XDG_STATE_HOME: f.dir, LOCALAPPDATA: f.dir, GIT_CONFIG_GLOBAL: path.join(f.dir, 'empty.gitconfig') }, stdio: 'pipe',
  });
  else {
    assert.equal(await instance.runAction(action), true, instance.feedback);
    assert.equal(instance.attention, null);
    if (action === 'merge') assert.equal(await instance.runAction('push'), true, instance.feedback);
  }
  assert.equal(fs.readFileSync(path.join(f.vault, 'daily.md'), 'utf8'), current);
  assert.equal(f.git(f.remote, 'show', 'main:daily.md'), current.trim());
  // Rewording a received line is ordinary editing: it saves with no review.
  const reworded = current.replace('supplies', 'groceries') + 'Another paragraph.\n';
  fs.writeFileSync(path.join(f.vault, 'daily.md'), reworded);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(instance.attention, null);
  assert.equal(f.git(f.remote, 'show', 'main:daily.md'), reworded.trim());
});

test('overlapping additions keep the version containing both sides; replacements still need review', () => {
  const { api } = load();
  const base = 'Plan: walk.\n', server = 'Plan: gentle walk.\n', current = 'Plan: gentle walk (done).\n';
  const merged = api.mergeNote(base, current, server);
  assert.equal(merged.clean, true); assert.equal(api.renderMerge(merged), current);
  assert.equal(api.renderMerge(api.mergeNote(base, server, current)), current);
  assert.equal(api.mergeNote(base, 'Plan: run (done).\n', server).clean, false);
  assert.equal(api.mergeNote('- [ ] task\n', '- [x] task today\n', '- [-] task today\n').clean, false);
});

test('diverged histories automatically merge when local wording contains all server additions', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'Plan: walk.\n');
  f.git(f.vault, 'add', '.'); f.git(f.vault, 'commit', '-m', 'Shared plan'); f.git(f.vault, 'push');
  const peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'Plan: gentle walk.\n');
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server addition'); f.git(peer, 'push');
  const current = 'Plan: gentle walk (done).\n';
  fs.writeFileSync(path.join(f.vault, 'note.md'), current);
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(instance.attention, null);
  assert.equal(fs.readFileSync(path.join(f.vault, 'note.md'), 'utf8'), current);
  assert.equal(f.git(f.remote, 'show', 'main:note.md'), current.trim());
  assert.equal(f.git(f.vault, 'ls-files', '-u'), '');
});

test('manual batch finishes locally, including after a partial resolution', async t => {
  const f = fixture(t), peer = makePeer(f);
  for (const file of ['a.md', 'b.md']) {
    fs.writeFileSync(path.join(peer, file), 'server\n');
    fs.writeFileSync(path.join(f.vault, file), 'local\n');
  }
  f.git(peer, 'add', '.'); f.git(peer, 'commit', '-m', 'Server'); f.git(peer, 'push');
  const { instance } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.runAction('merge'), false);
  await instance.runAction('review');
  assert.equal(instance.reviewLocalOnly, true);
  assert.equal(await instance.runAction('resolve', { ...instance.review[0], choice: 'phone' }), true);
  const resumed = load({ home: f.dir, vault: f.vault }).instance;
  assert.equal(await resumed.runAction('sync', { automatic: true }), false);
  assert.equal(await resumed.runAction('review'), true);
  assert.equal(resumed.review.length, 1);
  assert.equal(await resumed.runAction('resolve-batch', { items: [{ ...resumed.review[0], choice: 'server' }] }), true);
  assert.equal(await resumed.runAction('finish'), true, resumed.feedback);
  assert.equal(f.git(f.remote, 'show', 'main:a.md'), 'server');
  assert.equal(f.git(f.vault, 'show', 'HEAD:a.md'), 'local');
});

test('numbered review keeps independent edits and allows an edited preview for multiple choices', async t => {
  const f = fixture(t), peer = makePeer(f);
  fs.writeFileSync(path.join(peer, 'note.md'), 'a\nold\nb\nolder\nend');
  f.git(peer, 'commit', '-am', 'Base'); f.git(peer, 'push'); f.git(f.vault, 'pull');
  fs.writeFileSync(path.join(peer, 'note.md'), 'a\nremote\nb\nserver\nend');
  f.git(peer, 'commit', '-am', 'Server'); f.git(peer, 'push');
  fs.writeFileSync(path.join(f.vault, 'note.md'), 'intro\na\nlocal\nb\nphone\nend');
  const { instance, api } = load({ home: f.dir, vault: f.vault });
  assert.equal(await instance.syncVault(), false);
  assert.equal(await instance.runAction('review'), true);
  const entry = instance.review[0], clashes = entry.merge.blocks.filter(b => b.conflict);
  assert.deepEqual(Array.from(clashes, b => b.lines.local), [3, 5]);
  assert.deepEqual(Array.from(clashes, b => b.lines.server), [2, 4]);
  const choices = { [clashes[0].id]: 'local', [clashes[1].id]: 'server' };
  const preview = api.renderMerge(entry.merge, choices);
  assert.equal(preview, 'intro\na\nlocal\nb\nserver\nend');
  const content = preview + '\nreviewed';
  assert.equal(await instance.runAction('resolve-batch', { items: [{ ...entry, choice: 'merged', choices, content }] }), true, instance.feedback);
  assert.equal(await instance.syncVault(), true, instance.feedback);
  assert.equal(f.git(f.remote, 'show', 'main:note.md'), content);
});
