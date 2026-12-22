import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const packages: Record<string, string> = {
  'vern-llm': 'apps/docs/content/docs/changelog.mdx',
  'vern-llm-redis': 'apps/docs/content/docs/integrations/redis/changelog.mdx',
  'vern-llm-otel': 'apps/docs/content/docs/integrations/otel/changelog.mdx',
  'vern-llm-bedrock': 'apps/docs/content/docs/integrations/bedrock/changelog.mdx',
  'vern-llm-logger': 'apps/docs/content/docs/extensions/logger/changelog.mdx',
  'vern-llm-usage': 'apps/docs/content/docs/extensions/usage/changelog.mdx',
  'vern-llm-router': 'apps/docs/content/docs/extensions/router/changelog.mdx',
  'vern-llm-policy': 'apps/docs/content/docs/extensions/policy/changelog.mdx',
  'vern-llm-guard': 'apps/docs/content/docs/extensions/guard/changelog.mdx',
  'vern-llm-hedge': 'apps/docs/content/docs/extensions/hedge/changelog.mdx',
};

// Package folders: core sits directly under packages/, integrations and extensions in their own folder.
const dirs: Record<string, string> = {
  'vern-llm-redis': 'packages/integrations',
  'vern-llm-otel': 'packages/integrations',
  'vern-llm-bedrock': 'packages/integrations',
  'vern-llm-logger': 'packages/extensions',
  'vern-llm-usage': 'packages/extensions',
  'vern-llm-router': 'packages/extensions',
  'vern-llm-policy': 'packages/extensions',
  'vern-llm-guard': 'packages/extensions',
  'vern-llm-hedge': 'packages/extensions',
};

// Optional package names limit the run to those pages, so one package's release never
// rewrites another package's page. Without names every page is written. Each page written
// is printed, one path per line, so a caller can tell which files to commit.
const only = process.argv.slice(2);
for (const name of only) {
  if (!(name in packages)) {
    console.error(`No docs changelog page is configured for ${name}, skipping it.`);
  }
}

for (const [pkg, docPath] of Object.entries(packages)) {
  if (only.length > 0 && !only.includes(pkg)) continue;

  const changelogPath = `${dirs[pkg] ?? 'packages'}/${pkg}/CHANGELOG.md`;

  let changelog: string;
  try {
    changelog = await readFile(changelogPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // No release yet for this package, nothing to write.
      continue;
    }
    throw error;
  }

  const output = `---
title: Changelog
description: Release history and version notes for ${pkg}, generated from its Changesets releases
icon: Clock
---

${pkg} uses Changesets for versioning. The release history below is generated automatically.

${changelog}
`;

  // A new package's docs folder may not exist in the checkout yet.
  await mkdir(dirname(docPath), { recursive: true });
  await writeFile(docPath, output);
  console.log(docPath);
}
