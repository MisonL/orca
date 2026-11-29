// Wait until the running build answers on its DevTools port with a renderer page. Exit 0 when it does.
// Usage: node wait-page.mjs <port> <seconds>
const [port, seconds] = process.argv.slice(2)
const deadline = Date.now() + Number(seconds) * 1000
while (Date.now() < deadline) {
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
    const page = targets.find((t) => t.type === 'page' && String(t.url).includes('index.html'))
    if (page) {
      console.log(JSON.stringify({ page: page.url }))
      process.exit(0)
    }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 1000))
}
console.error('timed out waiting for a page')
process.exit(1)
