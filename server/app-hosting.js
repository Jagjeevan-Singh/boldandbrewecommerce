import express from 'express';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = express();
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const appShell = fileURLToPath(new URL('../dist/app-shell.html', import.meta.url));

app.use(express.static(dist, { extensions: ['html'] }));

app.get(/.*/, (req, res, next) => {
  if (req.path === '/api' || req.path.startsWith('/api/') || extname(req.path) || !req.accepts('html')) {
    return next();
  }
  res.sendFile(appShell);
});

const port = Number(process.env.PORT || 8080);
app.listen(port, '0.0.0.0', () => {
  console.log(`Storefront listening on port ${port}`);
});
