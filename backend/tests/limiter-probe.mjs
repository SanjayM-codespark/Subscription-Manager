// Child process used by auth-screen-cases.test.js: the real login rate limiter, with production-style limits
// (the test environment lifts them), on a throw-away server. Prints the HTTP status of each attempt as JSON.
process.env.NODE_ENV = 'development';
const express = (await import('express')).default;
const { authLimiter } = await import('../src/middleware/rate-limit.js');

const app = express();
app.post('/login', authLimiter, (_req, res) => res.status(401).json({ success: false }));
const server = app.listen(0, async () => {
  const statuses = [];
  let retryAfter = null;
  for (let i = 0; i < 25; i++) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/login`, { method: 'POST' });
    statuses.push(r.status);
    if (r.status === 429) { retryAfter = r.headers.get('retry-after'); }
  }
  console.log(JSON.stringify({ statuses, retryAfter }));
  server.close();
});
