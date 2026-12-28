# Working on the docs

The docs live in the source, right next to the code they explain. Each guide is a `@guide slug Page title` comment block, and the JavaScript API pages come from the JSDoc on each export. Add a new guide by writing its block and adding the slug to `site/navigation.js`.

Quote real code with `<!-- example examples/some-file.js -->` instead of pasting it. The site shows the file with its name on a tab, and `test/examples.test.js` makes sure it still works. The quickstart pulls in [examples/docs-start.js](../examples/docs-start.js), and most guides quote the [projects example app](../examples/projects/).

Write the way you'd explain it to a friend: plain words, short sentences, no filler. The [vision](../vision.md) covers why Cricket works the way it does.

```sh
pnpm install
pnpm docs:dev
pnpm docs:build
pnpm docs:test
```

After you change a guide, refresh the GitHub copies and commit them with the source:

```sh
pnpm --filter cricket-docs generate --write-markdown
```

Each page's search description is its intro: the prose before the first heading. So open every guide with a sentence or two that says what the page is for. Link previews use `site/public/og.png`, so update that card if the headline changes.

Restart the dev server after editing source comments. If code blocks look unstyled after changing the code theme, delete `site/.astro` first.

## Versions and publishing

Next builds from `main`. Each GitHub release gets its own npm package and a frozen copy of the docs.

1. Commit the version in `package.json` and merge it into `main`. Run `pnpm run test:package` to try the npm tarball in a fresh app.
2. Publish a GitHub release at that commit. Use the matching tag, like `v0.1.0`. For a version like `v0.2.0-rc.1`, check **Set as a pre-release**. Stable releases go to npm's `latest` tag and prereleases go to `next`.
3. The Release workflow checks the tagged commit, audits dependencies, runs the tests and builds the docs. It publishes the same tarball the fresh app installed, then attaches `cricket-docs-<tag>.tar.gz` to the release.

If a step fails after publishing, rerun the workflow. It skips npm when the published tarball matches byte for byte. If the contents differ, cut a new version. Keep the docs archive attached so older links keep working.

### First npm release

If the package doesn't exist yet, publish the first version from a clean, tested checkout of the release commit. Use the same Node 24 and npm versions as CI. Save the tested tarball outside the checkout.

```sh
release_dir=$(mktemp -d)
pnpm run test:package "$release_dir/cricket.tgz"
npm publish "$release_dir/cricket.tgz" --access public
```

Publish the matching GitHub release so the workflow can verify the package and attach the docs.

Before the first automated publish, configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for `Robdel12/cricket`, workflow `release.yml`, with permission to publish. Do this within two days of the first automated publish. A run that skips an existing version won't validate the connection.

### Hosting the docs

The Docs workflow downloads those archives and puts them next to Next. The homepage opens the latest stable release, or Next until there is one. Prereleases show up in the version picker. Each version has its own search, and switching versions takes you to that version's homepage.

To turn on deploys, set GitHub Pages to **GitHub Actions** and set the repository variable `CRICKET_DOCS_DEPLOY` to `true`. The workflow uploads a site artifact on `main` even before that.

The site lives at `/cricket/` by default. To serve it somewhere else, set the repository variable `CRICKET_DOCS_PATH` before the first release, and use the same path for local builds when you test it. Local builds go to `site/dist`, and the assembled site goes to `site/published`.

## Check search and version switching

```sh
pnpm --filter cricket-docs exec playwright-core install chromium
pnpm --filter cricket-docs test:browser
```
