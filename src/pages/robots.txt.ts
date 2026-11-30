import type { APIRoute } from 'astro';

// Base path with exactly one trailing slash, e.g. "/" or "/repo/".
const base = import.meta.env.BASE_URL.replace(/\/?$/, '/');

export const GET: APIRoute = ({ site }) => {
  // @astrojs/sitemap writes sitemap-index.xml, not sitemap.xml.
  const sitemapUrl = new URL(`${base}sitemap-index.xml`, site);

  const body = [
    'User-agent: *',
    `Allow: ${base}`,
    // Pagefind's search index is fetched by the browser, not useful to crawlers.
    `Disallow: ${base}pagefind/`,
    '',
    `Sitemap: ${sitemapUrl.href}`,
    '',
  ].join('\n');

  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
