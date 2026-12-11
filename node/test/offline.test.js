// Offline checks: no LaunchDarkly or OpenAI calls.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { promptOverride, pythonConstant, ROOT, syncedVariations } from '../evals/codePrompts.js';
import { EVAL_TOOLS, loadRows } from '../evals/runEvals.js';
import { citesSource, statesKeyFigures } from '../evals/scorers.js';
import { MEMBERS } from '../src/members.js';
import { loadCorpus, search } from '../src/retriever.js';
import { searchMemberPolicy, TOOLS } from '../src/tools.js';

const dataset = (name) => fileURLToPath(new URL(`../../evals/datasets/${name}`, import.meta.url));

test('corpus loads every policy document', () => {
  assert.equal(loadCorpus().length, 90);
});

for (const member of MEMBERS.values()) {
  test(`search never returns another plan's documents: ${member.planId}`, () => {
    for (const doc of search('copay deductible specialist emergency', member.planId)) {
      assert.ok(doc.planId === null || doc.planId === member.planId);
    }
  });
}

test('search finds the copays document', () => {
  const ids = search('specialist visit copay', 'TH-HMO-GOLD-2024').map((d) => d.docId);
  assert.ok(ids.includes('TH-HMO-GOLD-2024-copays-in-network'));
});

test('search matches singular and plural', () => {
  const ids = search('primary care copay', 'TH-HMO-GOLD-2024').map((d) => d.docId);
  assert.ok(ids.includes('TH-HMO-GOLD-2024-copays-in-network'));
});

test('search rejects unknown plan', () => {
  assert.throws(() => search('copay', 'TH-NOPE-2024'));
});

test("tool resolves the member's plan", () => {
  const found = searchMemberPolicy({ member_id: 'M-1003', query: 'telemedicine copay' });
  assert.equal(found.plan_id, 'TH-EPO-SILVER-2024');
  assert.equal(found.results[0].doc_id, 'TH-EPO-SILVER-2024-telemedicine');
});

test('tool rejects unknown member', () => {
  assert.throws(() => searchMemberPolicy({ member_id: 'M-9999', query: 'copay' }));
});

test('eval tools match app tools', () => {
  assert.deepEqual(
    EVAL_TOOLS.map((t) => t.key),
    Object.keys(TOOLS),
  );
});

for (const name of ['pr.jsonl', 'full.jsonl']) {
  test(`dataset is answerable: ${name}`, () => {
    for (const row of loadRows(dataset(name))) {
      const member = MEMBERS.get(row.variables.member_id);
      const corpus = loadCorpus()
        .filter((d) => d.planId === null || d.planId === member.planId)
        .map((d) => d.text)
        .join(' ');
      assert.ok(row.input && row.expectedOutput);
      for (const figure of row.metadata.must_include) {
        assert.ok(row.expectedOutput.toLowerCase().includes(figure.toLowerCase()));
        if (/\d/.test(figure)) assert.ok(corpus.includes(figure), `${figure} not in ${member.planId} documents`);
      }
    }
  });
}

test('PR rows are in the full set', () => {
  const full = new Set(loadRows(dataset('full.jsonl')).map((r) => JSON.stringify(r)));
  for (const row of loadRows(dataset('pr.jsonl'))) assert.ok(full.has(JSON.stringify(row)));
});

test('states-key-figures is fractional', () => {
  const row = { metadata: { must_include: ['$6,500', '$750'] } };
  assert.equal(statesKeyFigures(row, 'Your deductible is $6,500.'), 0.5);
  assert.equal(statesKeyFigures(row, '$6,500 deductible, $750 HSA'), 1);
});

test('states-key-figures fails a row without figures', () => {
  assert.equal(statesKeyFigures({}, '$6,500 deductible'), 0);
});

test('cites-source', () => {
  assert.equal(citesSource({}, 'Source: TH-HMO-GOLD-2024-copays-in-network'), 1);
  assert.equal(citesSource({}, 'Source: claims-preauth-frequently-asked-questions'), 1);
  assert.equal(citesSource({}, 'Your copay is $25.'), 0);
});

function syncedRepo() {
  const root = mkdtempSync(join(tmpdir(), 'synced-'));
  const configs = join(root, '.launchdarkly', 'demo', 'configs', 'policy-agent');
  mkdirSync(configs, { recursive: true });
  writeFileSync(
    join(root, 'prompts.py'),
    'OTHER = "x"\nPROMPT = """Answer from the excerpts.\nQuote dollar amounts exactly."""\n',
  );
  writeFileSync(
    join(configs, 'grounded.ref.yaml'),
    'formatVersion: 1\nfile: prompts.py\nformat: python\nselect: constants[id="PROMPT"]\nmap:\n  prompt: $\n',
  );
  writeFileSync(
    join(configs, 'concise.prompt.md'),
    '---\nformatVersion: 1\nmode: completion\nkey: concise\nname: concise\n---\n\n' +
      '<system>\nBe brief. Escaped tag: <\\/system>\n</system>\n\n<user>\n{{question}}\n</user>\n',
  );
  return root;
}

test('no override when the repository syncs nothing', () => {
  process.env.LD_PROJECT_KEY = 'demo';
  const root = mkdtempSync(join(tmpdir(), 'empty-'));
  assert.deepEqual(syncedVariations('policy-agent', root), []);
  assert.equal(promptOverride('policy-agent', 'grounded', 'messages', root), null);
});

test('reads synced variations from code', () => {
  process.env.LD_PROJECT_KEY = 'demo';
  const root = syncedRepo();
  const prompt = 'Answer from the excerpts.\nQuote dollar amounts exactly.';
  assert.deepEqual(syncedVariations('policy-agent', root), ['concise', 'grounded']);
  assert.deepEqual(promptOverride('policy-agent', 'grounded', 'messages', root), {
    messages: [{ role: 'system', content: prompt }],
  });
  assert.deepEqual(promptOverride('policy-agent', 'grounded', 'agent', root), { instructions: prompt });
  assert.deepEqual(promptOverride('policy-agent', 'concise', 'messages', root), {
    messages: [
      { role: 'system', content: 'Be brief. Escaped tag: </system>' },
      { role: 'user', content: '{{question}}' },
    ],
  });
  assert.equal(promptOverride('policy-agent', 'other', 'messages', root), null);
});

test('reads the linked SYSTEM_PROMPT from bootstrap/bootstrap.py', () => {
  const prompt = pythonConstant(join(ROOT, 'bootstrap', 'bootstrap.py'), 'SYSTEM_PROMPT');
  assert.ok(prompt.startsWith("You are ToggleHealth's policy assistant. You are helping member {{member_id}}.\n\n1."));
  assert.ok(prompt.endsWith('4. End with "Source:" followed by the doc_id of each excerpt you used.'));
});

test('reads Python string literals', () => {
  const root = mkdtempSync(join(tmpdir(), 'py-'));
  const file = join(root, 'p.py');
  writeFileSync(
    file,
    'A = "one\\ttwo\\\\n"\nB: str = (\n    "x"\n    \'y\'  # joined\n)\nC = r"raw\\n"\nD = f"no {A}"\nE = A + B\n',
  );
  assert.equal(pythonConstant(file, 'A'), 'one\ttwo\\n');
  assert.equal(pythonConstant(file, 'B'), 'xy');
  assert.equal(pythonConstant(file, 'C'), 'raw\\n');
  assert.throws(() => pythonConstant(file, 'D'));
  assert.throws(() => pythonConstant(file, 'E'));
  assert.throws(() => pythonConstant(file, 'MISSING'));
});

test('rejects a link it cannot read', () => {
  process.env.LD_PROJECT_KEY = 'demo';
  const root = syncedRepo();
  writeFileSync(
    join(root, '.launchdarkly/demo/configs/policy-agent/grounded.ref.yaml'),
    'formatVersion: 1\nfile: prompts.py\nformat: python\nselect: agents[id="x"]\nmap:\n  prompt: instructions\n',
  );
  assert.throws(() => promptOverride('policy-agent', 'grounded', 'messages', root));
});
