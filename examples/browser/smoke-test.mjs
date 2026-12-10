// Smoke test of the built example in headless Chromium: the page migrates,
// a note added through the form is listed, and is still there after a reload
// (saved to IndexedDB). Run after `npm run build`.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const port = 4175;
// vite's own CLI, not through npx, so that kill() stops the server itself
const vite = fileURLToPath(new URL('./node_modules/vite/bin/vite.js', import.meta.url));
const server = spawn(process.execPath, [vite, 'preview', '--port', String(port), '--strictPort'], { stdio: 'inherit' });
const browser = await chromium.launch();
try {
	const page = await browser.newPage();
	page.on('console', (msg) => console.log(`[page] ${msg.text()}`));
	for (let i = 0; ; i++) {
		try {
			await page.goto(`http://localhost:${port}/`);
			break;
		} catch (err) {
			if (i >= 50) throw err; // the preview server is still starting
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}
	const ready = async () => {
		await page.waitForSelector('#status[data-ready], #status[data-error]', { timeout: 60000 });
		const error = await page.getAttribute('#status', 'data-error');
		if (error) throw new Error(`the page failed: ${error}`);
	};
	await ready();
	console.log(await page.textContent('#status'), '| cross-origin isolated:', await page.evaluate(() => crossOriginIsolated));

	await page.fill('#title', 'Hello from Drizzle');
	await page.click('button');
	await page.waitForSelector('#notes[data-count="1"]');

	await page.reload();
	await ready();
	await page.waitForSelector('#notes[data-count="1"]');
	const text = await page.textContent('#notes li');
	if (!text?.startsWith('Hello from Drizzle')) throw new Error(`unexpected note: ${text}`);
	console.log('browser example ok:', text);
} finally {
	await browser.close();
	server.kill();
}
