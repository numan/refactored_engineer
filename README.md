# Refactored Engineer

Personal portfolio and blog, built with [Astro](https://astro.build) from the
[astro-navfolio](https://github.com/dodolalorc/astro-navfolio) template.

## Requirements

- Node.js 22.23.4 or later (`.nvmrc` pins 24, which Cloudflare builds use)
- pnpm (version pinned in `package.json`)

## Setup

```sh
pnpm install
```

## Commands

| Command                   | Action                                           |
| ------------------------- | ------------------------------------------------ |
| `pnpm dev`                | Start the dev server                             |
| `pnpm build`              | Build to `dist/` and index search                |
| `pnpm preview`            | Preview the production build (search works here) |
| `pnpm format:check`       | Run ESLint and Prettier checks                   |
| `pnpm post:new <slug>`    | New blog post draft (`--mdx` for MDX)            |
| `pnpm project:new <slug>` | New project page                                 |
| `pnpm vibe:new <slug>`    | New short note                                   |
| `pnpm media:new <slug>`   | New book, film, or music entry                   |

The pre-commit hook runs `format:check` and a full build.

## Where to edit

```text
src/config/site.toml   Site title, profile, navigation, home page, theme, comments
src/content/about.mdx  About page
src/content/blog/      Blog posts
src/content/projects/  Project pages (index.mdx is the projects landing text)
src/content/vibe/      Short notes
src/content/media/     Books, films, music
public/images/         Avatar and logo
public/favicon*        Browser icons
```

The template's module guides (theme palettes, comments, search, MDX
components) live in the
[upstream docs](https://github.com/navfolio/astro-navfolio-docs/tree/main/blog).

## Deploy (Cloudflare Workers)

`wrangler.jsonc` serves `dist/` as static assets. In the Cloudflare dashboard,
create a Worker from this Git repository and use:

- Build command: `pnpm build`
- Deploy command: `npx wrangler deploy`

Then set `url` in `src/config/site.toml` to your domain so the sitemap, RSS,
and canonical URLs are correct.
