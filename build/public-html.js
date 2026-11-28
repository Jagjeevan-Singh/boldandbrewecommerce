import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { publicPages, shopIntroduction, siteName, siteUrl } from '../src/publicPages.js';
import { simpleRecipes } from '../src/simpleRecipes.js';

const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = value => value.replace(/[&<>"]/g, char => htmlEntities[char]);
const link = (path, label) => `<a href="${escapeHtml(path)}">${escapeHtml(label)}</a>`;

function pageBody(path, heading, description) {
  if (path === '/') {
    const recipes = Object.keys(publicPages).filter(route => route.startsWith('/recipe/'));
    const recipeLinks = recipes.map(route => `<li>${link(route, publicPages[route][0])}</li>`).join('');
    return `<main class="initial-page"><h1>Shop Premium Instant Coffee</h1><p>${escapeHtml(description)}</p><p>${link('/products', 'Shop instant coffee')}</p><h2>Instant Coffee Recipes</h2><ul>${recipeLinks}</ul></main>`;
  }

  if (path === '/products') {
    return `<main class="initial-page"><h1>Shop Instant Coffee Powder</h1><p>${escapeHtml(shopIntroduction)} ${link('/shipping-policy', 'See delivery across India')}.</p></main>`;
  }

  if (path.startsWith('/recipe/')) {
    const recipe = simpleRecipes[path.split('/').at(-1)];
    const recipeDetails = recipe ? `<p>Preparation time: ${escapeHtml(recipe.prepTime)}. Serves ${escapeHtml(recipe.serves)}.</p>
      <h2>Ingredients</h2><ul>${recipe.ingredients.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
      <h2>Steps</h2><ol>${recipe.steps.map(step => `<li>${escapeHtml(step)}</li>`).join('')}</ol>` : '';
    return `<main class="initial-page"><h1>${escapeHtml(recipe?.title || heading)}</h1><p>${escapeHtml(recipe?.introduction || description)}</p>${recipeDetails}<p>${link('/products', 'Shop Bold & Brew instant coffee')}</p></main>`;
  }

  return '';
}

function renderPage(template, path, heading, description) {
  const title = escapeHtml(`${heading} | ${siteName}`);
  const summary = escapeHtml(description);
  const canonical = escapeHtml(siteUrl + path);
  return template
    .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
    .replace(/(<meta (?:name="description"|property="og:description"|name="twitter:description") content=")[^"]*/g, (_, opening) => opening + summary)
    .replace(/(<meta (?:property="og:title"|name="twitter:title") content=")[^"]*/g, (_, opening) => opening + title)
    .replace('</head>', () => `  <link rel="canonical" href="${canonical}" />\n  <meta property="og:url" content="${canonical}" />\n  </head>`)
    .replace('<div id="root"></div>', () => `<div id="root">${pageBody(path, heading, description)}</div>`);
}

export function publicHtml() {
  return {
    name: 'boldandbrew-public-html',
    apply: 'build',
    async writeBundle({ dir }) {
      const indexPath = resolve(dir, 'index.html');
      const template = await readFile(indexPath, 'utf8');
      const appShell = template
        .replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(siteName)}</title>`)
        .replace(/^[ \t]*<meta (?:name="description"|property="og:description"|name="twitter:description") [^\n]+\n/gm, '')
        .replace(/(<meta (?:property="og:title"|name="twitter:title") content=")[^"]*/g, (_, opening) => opening + escapeHtml(siteName));
      await writeFile(resolve(dir, 'app-shell.html'), appShell);

      await Promise.all(Object.entries(publicPages).map(async ([path, [title, description]]) => {
        const output = path === '/' ? indexPath : resolve(dir, `.${path}.html`);
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, renderPage(template, path, title, description));
      }));
    },
  };
}
