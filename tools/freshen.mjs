#!/usr/bin/env node
/**
 * The 3-day date refresh (CLAUDE.md, "Freshness").
 *
 * Every indexable page shows, under its H1:
 *
 *   Published 20 November 2026 · The details on this page are updated as on 26 November 2026.
 *
 * and the same two dates sit in the page's JSON-LD WebPage node
 * (datePublished, dateModified) and in sitemap.xml (lastmod). This script
 * moves the "updated" date to today, rewords the sentence (a different frame
 * on every page, rotating each run), and keeps all three places identical.
 *
 *   node tools/freshen.mjs                  refresh to today (India time)
 *   node tools/freshen.mjs --date 2026-12-01
 *   node tools/freshen.mjs --if-due         only when tools/freshness.json's
 *                                           everyDays have passed (the scheduled run)
 *   node tools/freshen.mjs --check          change nothing; exit 1 if any page,
 *                                           schema or sitemap date disagrees
 *
 * What it changes, and nothing else:
 *   - the <p class="page-date"> line (inserted after the first </h1> if missing)
 *   - every <time … data-updated> on the page ("the details are as of …")
 *   - dateModified (and a missing datePublished) on the JSON-LD WebPage node,
 *     and "as of <old date>" inside JSON-LD text, such as FAQ answers
 *   - every <lastmod> in sitemap.xml
 *   - "as of <old date>" in llms.txt and llms-full.txt
 *
 * datePublished never moves once set. A page without one takes the day its
 * file was first committed, or today for a page not yet committed.
 * Dates that are facts rather than page dates ("as of June 2026",
 * "As of 11 June 2026", another project's date) are not touched: only the
 * previous update date, in full, is replaced.
 *
 * No dependencies. Run from anywhere; paths resolve from this file.
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = join(ROOT, 'site');
const STATE = join(ROOT, 'tools', 'freshness.json');

/* Sentence frames. Each page gets a different one, and each run moves every
   page to the next, so no page repeats its sentence on consecutive runs.
   Keep them plain: no em dashes, no source attribution, nothing that claims a
   person checked something. */
const FRAMES = [
  'The details on this page are updated as on {date}.',
  'This page was last updated on {date}.',
  'Details on this page are current as on {date}.',
  'Updated on {date} with the latest project details.',
  'The information on this page is as on {date}.',
  'Project details on this page were updated on {date}.',
  'Information updated as on {date}.',
  'This page reflects the project details as on {date}.',
  'Last updated on {date}.',
  'The project details here were refreshed on {date}.',
  'Details last revised on {date}.',
  'The details shown here are as on {date}.',
  'These details were last updated on {date}.',
  'Page details updated as on {date}.'
];

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const long = iso => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};
const todayIndia = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const timeTag = (iso, attr) => `<time datetime="${iso}" ${attr}>${long(iso)}</time>`;

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const opt = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };

const state = JSON.parse(readFileSync(STATE, 'utf8'));
const origin = readFileSync(join(SITE, 'robots.txt'), 'utf8').match(/Sitemap:\s*(https?:\/\/[^/\s]+)/)[1];

/* Indexable pages, in a fixed order so the frame each page gets is stable. */
const pages = readdirSync(SITE)
  .filter(f => f.endsWith('.html') && !f.startsWith('google'))
  .filter(f => !/<meta name="robots" content="[^"]*noindex/.test(readFileSync(join(SITE, f), 'utf8')))
  .sort();

const urlOf = f => f === 'index.html' ? origin : `${origin}/${f.replace(/\.html$/, '')}`;

/* JSON-LD: every block, parsed, with a way to put it back exactly as the
   pages write it (JSON.stringify with two-space indent round-trips them). */
const LD = /(<script type="application\/ld\+json">\n)([\s\S]*?)(\n\s*<\/script>)/g;
const webPageNodes = data => (data['@graph'] || [data]).filter(n =>
  [].concat(n['@type']).includes('WebPage'));

function walkStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map(v => walkStrings(v, fn));
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) value[k] = walkStrings(value[k], fn);
  }
  return value;
}

function firstCommitDate(file) {
  try {
    const out = execFileSync('git', ['log', '--diff-filter=A', '--follow', '--format=%ad',
      '--date=format-local:%Y-%m-%d', '--', file], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TZ: 'Asia/Kolkata' } })
      .toString().trim().split('\n').filter(Boolean);
    return out.at(-1);
  } catch { return undefined; }
}

/* ---------- --check: report, change nothing ---------- */
if (flag('--check')) {
  const problems = [];
  const sitemap = readFileSync(join(SITE, 'sitemap.xml'), 'utf8');
  for (const f of pages) {
    const html = readFileSync(join(SITE, f), 'utf8');
    const line = html.match(/<p class="page-date"[\s\S]*?<\/p>/);
    if (!line) { problems.push(`${f}: no page-date line`); continue; }
    const shownPub = line[0].match(/datetime="([\d-]+)" data-published/)?.[1];
    const shownUpd = [...html.matchAll(/<time datetime="([\d-]+)" data-updated>([^<]*)<\/time>/g)];
    const nodes = [...html.matchAll(LD)].flatMap(m => webPageNodes(JSON.parse(m[2])));
    if (nodes.length !== 1) problems.push(`${f}: expected one WebPage node, found ${nodes.length}`);
    const node = nodes[0] || {};
    if (shownPub !== node.datePublished) problems.push(`${f}: shown published ${shownPub}, schema ${node.datePublished}`);
    for (const [, iso, text] of shownUpd) {
      if (iso !== state.updated || text !== long(iso)) problems.push(`${f}: shown updated ${iso} "${text}", expected ${state.updated}`);
    }
    if (node.dateModified !== state.updated) problems.push(`${f}: schema dateModified ${node.dateModified}, expected ${state.updated}`);
    const lastmod = sitemap.match(new RegExp(`<loc>${escapeRe(urlOf(f))}</loc>\\s*<lastmod>([^<]+)</lastmod>`))?.[1];
    if (lastmod !== state.updated) problems.push(`${f}: sitemap lastmod ${lastmod}, expected ${state.updated}`);
    const firstP = html.slice(html.indexOf('</h1>')).replace(/^<\/h1><p class="page-date"[\s\S]*?<\/p>/, '').match(/<p[ >][^>]*>[\s\S]{0,40}/)?.[0] || '';
    if (!/^<p class="[^"]*"><a class="home-link" href="\/">/.test(firstP)) problems.push(`${f}: first words do not link to the home page`);
  }
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  console.log(`OK: ${pages.length} pages, schema and sitemap all say updated ${state.updated}.`);
  process.exit(0);
}

/* ---------- refresh ---------- */
const date = opt('--date') || todayIndia();
if (!ISO.test(date)) { console.error(`Not a date: ${date}`); process.exit(1); }
const age = daysBetween(state.updated, date);
if (age < 0) { console.error(`${date} is before the last update, ${state.updated}; dates only move forward.`); process.exit(1); }
if (age === 0) { console.log(`Already updated on ${date}.`); process.exit(0); }
if (flag('--if-due') && age < state.everyDays) {
  console.log(`Not due: last updated ${state.updated}, ${age} of ${state.everyDays} days ago.`);
  process.exit(0);
}

const oldLong = long(state.updated);
const asOfOld = new RegExp(`(as (?:of|on)\\s*\\|?\\s*)${escapeRe(oldLong)}`, 'g');
const cycle = state.cycle + 1;

pages.forEach((f, i) => {
  const path = join(SITE, f);
  let html = readFileSync(path, 'utf8');

  /* JSON-LD first: the published date lives there. */
  let published;
  html = html.replace(LD, (all, open, body, close) => {
    const data = JSON.parse(body);
    for (const node of webPageNodes(data)) {
      published = node.datePublished
        || html.match(/datetime="([\d-]+)" data-published/)?.[1]
        || firstCommitDate(`site/${f}`)
        || date;
      node.datePublished = published;
      node.dateModified = date;
    }
    walkStrings(data, s => s.replace(asOfOld, `$1${long(date)}`));
    return open + JSON.stringify(data, null, 2) + close;
  });
  if (!published) throw new Error(`${f}: no JSON-LD WebPage node to carry the dates`);

  /* The visible line. */
  const sentence = FRAMES[(cycle + i) % FRAMES.length].replace('{date}', timeTag(date, 'data-updated'));
  const line = `<p class="page-date">Published ${timeTag(published, 'data-published')} · <span>${sentence}</span></p>`;
  if (/<p class="page-date"[\s\S]*?<\/p>/.test(html)) {
    html = html.replace(/<p class="page-date"[\s\S]*?<\/p>/, line);
  } else if (html.includes('</h1>')) {
    html = html.replace('</h1>', `</h1>${line}`);
  } else {
    throw new Error(`${f}: no </h1> to put the page-date line after`);
  }

  /* Every other "details are as of …" date on the page. */
  html = html.replace(/<time datetime="[\d-]+" data-updated>[^<]*<\/time>/g, timeTag(date, 'data-updated'));

  writeFileSync(path, html);
});

/* Sitemap: every listed page was just updated. */
const sitemapPath = join(SITE, 'sitemap.xml');
writeFileSync(sitemapPath, readFileSync(sitemapPath, 'utf8').replace(/<lastmod>[^<]*<\/lastmod>/g, `<lastmod>${date}</lastmod>`));

/* llms.txt and llms-full.txt: the "as of" date only. */
for (const f of ['llms.txt', 'llms-full.txt']) {
  const p = join(SITE, f);
  if (existsSync(p)) writeFileSync(p, readFileSync(p, 'utf8').replace(asOfOld, `$1${long(date)}`));
}

writeFileSync(STATE, JSON.stringify({ ...state, updated: date, cycle }, null, 2) + '\n');
console.log(`Updated ${pages.length} pages, the sitemap and llms files to ${date} (was ${state.updated}).`);
console.log('Next: in Search Console, inspect and request indexing for the home page (then the',
  'overview, FAQs, location and contact pages as the daily limit allows), and resubmit sitemap.xml.');
