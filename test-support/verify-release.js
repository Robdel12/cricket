import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import manifest from '../package.json' with { type: 'json' };

// The docs build has already checked the tag syntax and the exact Git commit.
export function releasePlan({ version, tag, prerelease, tarball, published }) {
  if (tag !== `v${version}`)
    throw new Error(`Release tag must match package.json (v${version}).`);
  if (version.includes('-') !== prerelease)
    throw new Error('The GitHub prerelease checkbox must match the package version.');

  if (published) {
    let integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
    if (published.dist?.integrity !== integrity)
      throw new Error(`npm already has different contents for ${version}. Cut a new version.`);
  }

  return { publish: !published, tag: prerelease ? 'next' : 'latest' };
}

async function publishedVersion({ name, version }) {
  let url = `https://registry.npmjs.org/${name.replace('/', '%2F')}/${version}`;
  let response = await fetch(url);
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`Could not check ${name}@${version} on npm (HTTP ${response.status}).`);
  return response.json();
}

if (import.meta.main) {
  let plan = releasePlan({
    version: manifest.version,
    tag: process.env.CRICKET_DOCS_VERSION,
    prerelease: JSON.parse(process.env.PRERELEASE),
    tarball: await readFile(process.argv[2]),
    published: await publishedVersion(manifest)
  });
  console.log(`publish=${plan.publish}`);
  console.log(`tag=${plan.tag}`);
}
