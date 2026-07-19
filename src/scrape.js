#!/usr/bin/env node

import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { chromium } from 'playwright';
import TurndownService from 'turndown';

const DEFAULT_DELAY_MS = 350;

function usage(exitCode = 0) {
  console.log(`
Uso:
  npm run scrape -- --url https://ejemplo.com/guia [opciones]

Opciones:
  --output <carpeta>       Carpeta de salida (por defecto: output)
  --nav <selector>         Selector del menú lateral; se detecta automáticamente si se omite
  --content <selector>     Selector del contenido principal; se detecta automáticamente si se omite
  --max-pages <n>          Límite de páginas (por defecto: 500)
  --delay <ms>             Espera entre páginas (por defecto: 350)
  --ignore-robots          No consulta ni aplica robots.txt (úsalo sólo si estás autorizado)
  --keep-output            Conserva archivos anteriores en la carpeta de salida
  --help                   Muestra esta ayuda

Ejemplo:
  npm run scrape -- --url https://docs.ejemplo.com/guia --output mi-guia
`);
  process.exit(exitCode);
}

function parseArgs(argv) {
  const args = {
    output: 'output',
    maxPages: 500,
    delay: DEFAULT_DELAY_MS,
    keepOutput: false,
    ignoreRobots: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help') usage();
    if (arg === '--keep-output') { args.keepOutput = true; continue; }
    if (arg === '--ignore-robots') { args.ignoreRobots = true; continue; }

    const key = arg.slice(2);
    if (!['url', 'output', 'nav', 'content', 'max-pages', 'delay'].includes(key) || !arg.startsWith('--')) {
      console.error(`Opción desconocida: ${arg}`);
      usage(1);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      console.error(`Falta el valor de ${arg}`);
      usage(1);
    }
    i += 1;
    if (key === 'max-pages') args.maxPages = Number(value);
    else if (key === 'delay') args.delay = Number(value);
    else if (key === 'max-pages') args.maxPages = Number(value);
    else args[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
  }

  if (!args.url || !Number.isInteger(args.maxPages) || args.maxPages < 1 || !Number.isFinite(args.delay) || args.delay < 0) {
    console.error('Revisa --url, --max-pages y --delay.');
    usage(1);
  }
  try { args.url = new URL(args.url).href; } catch { console.error('--url debe ser una URL válida.'); usage(1); }
  return args;
}

function normalizedUrl(value) {
  const url = new URL(value);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
  }
  return url.href;
}

function isCrawlable(url, startUrl) {
  const isFile = /\.[a-z0-9]{1,8}$/i.test(startUrl.pathname);
  const sectionRoot = startUrl.pathname.endsWith('/')
    ? startUrl.pathname
    : isFile
      ? startUrl.pathname.replace(/[^/]*$/, '')
      : `${startUrl.pathname}/`;
  return ['http:', 'https:'].includes(url.protocol)
    && url.origin === startUrl.origin
    && (url.pathname === startUrl.pathname || url.pathname.startsWith(sectionRoot));
}

function outputPathFor(url, outputDir) {
  const decoded = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, '');
  const parts = (decoded || 'inicio').split('/').map((part) =>
    part.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-') || 'pagina',
  );
  const filename = `${parts.pop() || 'inicio'}.md`;
  return path.join(outputDir, ...parts, filename);
}

function markdownService() {
  const service = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '_',
  });
  service.remove(['script', 'style', 'noscript', 'svg', 'button', 'form', 'input', 'iframe']);
  service.addRule('preCode', {
    filter: (node) => node.nodeName === 'PRE',
    replacement: (_content, node) => {
      const code = node.textContent.trim();
      const language = node.querySelector('code')?.className.match(/language-([\w-]+)/)?.[1] ?? '';
      return `\n\n\`\`\`${language}\n${code}\n\`\`\`\n\n`;
    },
  });
  return service;
}

function cleanMarkdown(markdown) {
  return markdown
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+|\s+$/g, '')
    .replace(/\[\s*\]\([^)]*\)/g, '')
    .trim();
}

function matchesRobots(pathname, pattern) {
  if (!pattern) return false;
  const exact = pattern.endsWith('$');
  const source = (exact ? pattern.slice(0, -1) : pattern)
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const expression = `^${source}${exact ? '$' : '.*'}`;
  return new RegExp(expression).test(pathname);
}

async function getRobotsPolicy(browser, startUrl, ignoreRobots) {
  if (ignoreRobots) return { allowed: () => true, source: 'omitido por --ignore-robots' };
  const robotsUrl = new URL('/robots.txt', startUrl).href;
  try {
    const response = await browser.contexts()[0].request.get(robotsUrl, { timeout: 10_000 });
    if (!response.ok()) return { allowed: () => true, source: 'robots.txt no disponible' };
    const lines = (await response.text()).replace(/\r/g, '').split('\n');
    const rules = [];
    let applies = false;
    for (const rawLine of lines) {
      const line = rawLine.replace(/\s*#.*/, '').trim();
      const separator = line.indexOf(':');
      if (separator < 0) continue;
      const field = line.slice(0, separator).trim().toLowerCase();
      const value = line.slice(separator + 1).trim();
      if (field === 'user-agent') applies = value === '*';
      if (applies && (field === 'allow' || field === 'disallow') && value) rules.push({ field, value });
    }
    return {
      allowed(url) {
        const matching = rules.filter((rule) => matchesRobots(new URL(url).pathname, rule.value));
        if (!matching.length) return true;
        matching.sort((a, b) => b.value.length - a.value.length || (a.field === 'allow' ? -1 : 1));
        return matching[0].field === 'allow';
      },
      source: robotsUrl,
    };
  } catch {
    return { allowed: () => true, source: 'robots.txt no se pudo consultar' };
  }
}

async function expandNavigation(page, navSelector) {
  const nav = page.locator(navSelector).first();
  if (!(await nav.count())) return;
  // Abre accordions/details de forma iterativa: los elementos hijos suelen aparecer tras cada clic.
  for (let round = 0; round < 20; round += 1) {
    const toggles = nav.locator('details:not([open]) > summary, button[aria-expanded="false"], [role="button"][aria-expanded="false"]');
    const count = await toggles.count();
    if (!count) break;
    let clicked = 0;
    for (let index = 0; index < count; index += 1) {
      try {
        const toggle = toggles.nth(index);
        if (await toggle.isVisible()) { await toggle.click({ timeout: 1_500 }); clicked += 1; }
      } catch { /* Un botón no navegable no debe abortar la exportación. */ }
    }
    if (!clicked) break;
  }
}

async function discoverLinks(page, navSelector, startUrl) {
  const hrefs = await page.locator(`${navSelector} a[href]`).evaluateAll((anchors) => anchors.map((anchor) => anchor.href));
  return [...new Set(hrefs.map(normalizedUrl).filter((href) => isCrawlable(new URL(href), startUrl)))];
}

async function resolveSelector(page, preferred, candidates) {
  if (preferred) return preferred;
  for (const selector of candidates) {
    const locator = page.locator(selector).first();
    if (await locator.count() && await locator.isVisible()) return selector;
  }
  return null;
}

async function extractPage(page, args) {
  const navSelector = await resolveSelector(page, args.nav, ['aside nav', 'nav[aria-label*="avigation" i]', 'aside', 'nav']);
  if (navSelector) await expandNavigation(page, navSelector);
  const contentSelector = await resolveSelector(page, args.content, ['main article', 'article', 'main', '[role="main"]']);
  if (!contentSelector) throw new Error('No se encontró el contenido principal. Prueba --content "selector".');
  const { title, html } = await page.locator(contentSelector).first().evaluate((element) => {
    const copy = element.cloneNode(true);
    copy.querySelectorAll('nav, aside, header, footer, .breadcrumbs, [aria-label*="breadcrumb" i]').forEach((node) => node.remove());
    return { title: document.title, html: copy.innerHTML };
  });
  return { title, html, navSelector };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startUrl = new URL(normalizedUrl(args.url));
  const outputDir = path.resolve(args.output);
  if (!args.keepOutput) await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ userAgent: 'documentation-to-markdown/1.0 (personal documentation export)' });
  const robots = await getRobotsPolicy(browser, startUrl, args.ignoreRobots);
  console.log(`Política de rastreo: ${robots.source}`);

  const queue = [startUrl.href];
  const queued = new Set(queue);
  const visited = new Set();
  const pages = [];
  const turndown = markdownService();

  try {
    while (queue.length && pages.length < args.maxPages) {
      const url = queue.shift();
      if (visited.has(url)) continue;
      visited.add(url);
      if (!robots.allowed(url)) { console.log(`Omitida (robots.txt): ${url}`); continue; }

      console.log(`[${pages.length + 1}] ${url}`);
      try {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await page.waitForTimeout(150);
        if (!response || !response.ok()) throw new Error(`HTTP ${response?.status() ?? 'sin respuesta'}`);
        const extracted = await extractPage(page, args);
        const markdown = cleanMarkdown(turndown.turndown(extracted.html));
        if (!markdown) throw new Error('El contenido principal quedó vacío.');
        const finalUrl = normalizedUrl(page.url());
        const filePath = outputPathFor(new URL(finalUrl), outputDir);
        await mkdir(path.dirname(filePath), { recursive: true });
        const heading = markdown.startsWith('# ') ? '' : `# ${extracted.title}\n\n`;
        await writeFile(filePath, `<!-- Fuente: ${finalUrl} -->\n\n${heading}${markdown}\n`, 'utf8');
        pages.push({ title: extracted.title, url: finalUrl, file: path.relative(outputDir, filePath) });

        if (extracted.navSelector) {
          for (const link of await discoverLinks(page, extracted.navSelector, startUrl)) {
            if (!queued.has(link) && !visited.has(link)) { queued.add(link); queue.push(link); }
          }
        }
      } catch (error) {
        console.warn(`  No se pudo exportar: ${error.message}`);
      }
      if (args.delay) await page.waitForTimeout(args.delay);
    }
  } finally {
    await browser.close();
  }

  const index = [
    '# Índice de la documentación',
    '',
    `Fuente inicial: ${startUrl.href}`,
    `Páginas exportadas: ${pages.length}`,
    '',
    ...pages.map((item) => `- [${item.title || item.file}](${item.file.split(path.sep).map(encodeURIComponent).join('/')}) — ${item.url}`),
    '',
  ].join('\n');
  await writeFile(path.join(outputDir, 'README.md'), index, 'utf8');
  await writeFile(path.join(outputDir, 'manifest.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), startUrl: startUrl.href, pages }, null, 2)}\n`, 'utf8');
  console.log(`\nListo: ${pages.length} páginas en ${outputDir}`);
  if (queue.length) console.log(`Se alcanzó --max-pages (${args.maxPages}); quedan enlaces sin recorrer.`);
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
