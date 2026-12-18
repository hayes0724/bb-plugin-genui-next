# Agents in GenUI Next

Commit as `hayes0724 <12520996+hayes0724@users.noreply.github.com>` with [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) messages and no co-author or generated-by trailers. Releases follow [Semantic Versioning](https://semver.org/) with `vX.Y.Z` tags.

## Before every release

Before tagging a version, bring the docs up to date and commit that first, so the tag
includes it:

1. Read what changed since the last `vX.Y.Z` tag: `CHANGELOG.md` [Unreleased],
   `git log --no-merges <last-tag>..HEAD`, and the pull requests merged since that tag
   (`gh pr list --state merged --search "merged:>=<tag date>"`).
2. Make sure every user-visible change has a changelog entry.
3. Update what describes each change: the README (features, settings, commands and screenshots), the files under `docs/`, and the plugin's marketplace listing text.
4. Check that the examples, commands and screenshots in those docs still match what ships.
5. Commit as `docs: update the docs for vX.Y.Z`, then tag.

If nothing user-visible changed, say so in the release's pull request and skip steps 3
and 4. The full procedure is the software-guide skill's "Before every release" section
(`~/.bb/skills/software-guide/references/publish.md`).
