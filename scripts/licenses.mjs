#!/usr/bin/env node
// License gate and third-party notices for installed dependencies.
// Usage: node scripts/licenses.mjs check
//        node scripts/licenses.mjs notices <output-file>
//        node scripts/licenses.mjs sbom <output-file>
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const policy = {
  // Licenses allowed in code that ships with the application.
  runtime: ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'BlueOak-1.0.0', '0BSD'],
  // Additionally allowed in build and test tooling that is not shipped.
  development: ['MPL-2.0'],
  // Reviewed exceptions: "name@version": "license". Empty until the owner approves one.
  exceptions: {},
  // Packages that ship without a license file: the reviewed source of their notice text.
  noticeOverrides: {
    'abstract-logging@2.0.1': {
      source: 'package.json declares MIT; the README links to the author\'s MIT license page',
      text: `MIT License

Copyright (c) James Sumners

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of
the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
    },
  },
};

const noticeFile = /^(licen[cs]e|copying|notice)(\.|-|$)/i;

export function evaluate(groups, scope, rules = policy) {
  const allowed = new Set(scope === 'runtime' ? rules.runtime : [...rules.runtime, ...rules.development]);
  const problems = [];
  for (const [license, packages] of Object.entries(groups)) {
    for (const entry of packages) {
      for (const version of entry.versions) {
        const id = `${entry.name}@${version}`;
        if (allowed.has(license) || rules.exceptions[id] === license) continue;
        problems.push(`${id}: ${license} is not allowed for ${scope} dependencies`);
      }
    }
  }
  return problems;
}

export function collectNotices(groups, overrides = policy.noticeOverrides) {
  const notices = [];
  const missing = [];
  for (const [license, packages] of Object.entries(groups)) {
    for (const entry of packages) {
      for (const [index, version] of entry.versions.entries()) {
        const path = entry.paths[index] ?? entry.paths[0];
        const files = readdirSync(path).filter((file) => noticeFile.test(file)).sort();
        const texts = files.map((file) => ({ file, text: readFileSync(join(path, file), 'utf8').trim() }));
        const override = overrides[`${entry.name}@${version}`];
        if (texts.length === 0 && override) texts.push({ file: `Notice reconstructed: ${override.source}`, text: override.text });
        if (texts.length === 0) missing.push(`${entry.name}@${version}: no license or notice file`);
        notices.push({ name: entry.name, version, license, texts });
      }
    }
  }
  notices.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return { notices, missing };
}

export function renderNotices(notices) {
  const parts = ['# Third-party notices', '', 'AI Command Center includes the following third-party packages.', ''];
  for (const notice of notices) {
    parts.push(`## ${notice.name} ${notice.version}`, '', `License: ${notice.license}`, '');
    for (const { file, text } of notice.texts) parts.push(`### ${file}`, '', '```text', text, '```', '');
  }
  return `${parts.join('\n')}\n`;
}

function pnpm(args) {
  return execFileSync('pnpm', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });
}

function licenses(scope) {
  const output = pnpm(['licenses', 'list', scope === 'runtime' ? '--prod' : '--dev', '--json']).trim();
  return output ? JSON.parse(output) : {};
}

function main([command, output]) {
  if (command === 'check') {
    const problems = [...evaluate(licenses('runtime'), 'runtime'), ...evaluate(licenses('development'), 'development')];
    const { missing } = collectNotices(licenses('runtime'));
    for (const problem of [...problems, ...missing]) console.error(problem);
    if (problems.length || missing.length) process.exit(1);
    console.log('Dependency licenses comply with the policy.');
    return;
  }
  if (command === 'notices' && output) {
    const { notices, missing } = collectNotices(licenses('runtime'));
    if (missing.length) {
      for (const problem of missing) console.error(problem);
      process.exit(1);
    }
    writeFileSync(output, renderNotices(notices));
    console.log(`Wrote notices for ${notices.length} packages to ${output}.`);
    return;
  }
  if (command === 'sbom' && output) {
    writeFileSync(output, pnpm(['sbom', '--sbom-format', 'cyclonedx', '--prod']));
    console.log(`Wrote CycloneDX SBOM to ${output}.`);
    return;
  }
  console.error('Usage: licenses.mjs check | notices <file> | sbom <file>');
  process.exit(2);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
