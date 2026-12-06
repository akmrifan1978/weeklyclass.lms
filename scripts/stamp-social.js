/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Gives a shared link something to show.
 *
 * WHAT THIS FIXES. A link to this app pasted into WhatsApp showed a white
 * rectangle with two grey loading bars. WhatsApp, like every other messenger,
 * does not run JavaScript: it fetches the page, reads the tags in the head,
 * and builds a card from them. This app is a single-page app, so what arrives
 * is an empty shell — and with no Open Graph tags in it there was nothing to
 * describe, so the preview showed the app mid-load. Every ticket a family
 * forwarded looked broken before anybody opened it.
 *
 * The tags come from the same Settings document the manifest is branded from,
 * so an admin who changes the centre's name or logo changes what a shared
 * link looks like, without touching the code.
 *
 * WHAT IT CANNOT DO. Every URL in this app serves the same HTML, so every
 * shared link gets the same card: the centre's name, its line, its logo. A
 * ticket link cannot show that ticket's own details — that would need the
 * page to be rendered per URL on a server, which this free static hosting
 * does not do. A correct, recognisable card beats a screenshot of a loading
 * screen either way.
 *
 * Never fails a deploy: a page with no card is a working page.
 */
const fs = require('node:fs');
const path = require('node:path');

const { brandLogo } = require('./lib/branding-manifest');

const ROOT = path.resolve(__dirname, '..');
const INDEX = path.join(ROOT, 'dist', 'index.html');
const SITE = 'https://weeklyclass-lms.web.app';

/** The bundled icon, for a centre that has uploaded no logo of its own. */
const FALLBACK_IMAGE = `${SITE}/icons/icon-512.png`;

async function settings() {
  const keyPath = path.join(ROOT, 'serviceAccount.json');
  if (!fs.existsSync(keyPath)) return null;

  const { initializeApp, cert, getApps } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  if (getApps().length === 0) initializeApp({ credential: cert(require(keyPath)) });

  const snap = await getFirestore().collection('settings').doc('app').get();
  return snap.exists ? snap.data() : null;
}

/** Quotes a value for an HTML attribute. A centre named "Al Khair & Co" must
 *  not break the tag it appears in. */
function attr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tags({ name, description, image }) {
  const lines = [
    ['og:site_name', name],
    ['og:title', name],
    ['og:description', description],
    ['og:type', 'website'],
    ['og:url', SITE],
    ['og:image', image],
    // Stated because WhatsApp picks the big card or the small thumbnail from
    // the dimensions, and guesses badly without them.
    ['og:image:width', '512'],
    ['og:image:height', '512'],
    ['og:locale', 'en'],
  ]
    .filter(([, value]) => value)
    .map(([property, value]) => `<meta property="${property}" content="${attr(value)}" />`);

  lines.push(`<meta name="twitter:card" content="summary" />`);
  lines.push(`<meta name="twitter:title" content="${attr(name)}" />`);
  if (description) {
    lines.push(`<meta name="twitter:description" content="${attr(description)}" />`);
  }
  if (image) lines.push(`<meta name="twitter:image" content="${attr(image)}" />`);

  return lines.join('\n    ');
}

async function main() {
  if (!fs.existsSync(INDEX)) {
    console.log('  · stamp-social: no dist/index.html — run the export first');
    return;
  }

  let config = null;
  try {
    config = await settings();
  } catch (error) {
    // The centre's own name is nice to have; the tags are the point.
    console.warn('  ! stamp-social: could not read settings:', error.message);
  }

  const name = String(config?.appName || 'WeeklyClass LMS').trim();
  const description = String(
    config?.tagline || 'Empowering Islamic Learning Through Technology'
  ).trim();
  // An uploaded logo is already an absolute URL. Open Graph requires one:
  // a relative path is simply ignored, which is how a card ends up blank.
  const logo = brandLogo(config);
  const image = /^https?:\/\//i.test(logo) ? logo : FALLBACK_IMAGE;

  let html = fs.readFileSync(INDEX, 'utf8');

  if (html.includes('property="og:title"')) {
    console.log('  · stamp-social: already stamped');
    return;
  }
  if (!html.includes('</head>')) {
    console.warn('  ! stamp-social: no </head> in index.html, left alone');
    return;
  }

  html = html.replace('</head>', `  ${tags({ name, description, image })}\n  </head>`);
  fs.writeFileSync(INDEX, html);
  console.log(`  ✓ stamp-social: link previews show "${name}"`);
}

main().catch((error) => {
  console.warn('  ! stamp-social:', error && error.message ? error.message : error);
});
