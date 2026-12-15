/** Capture a stable JPEG for the interface guides. */
export async function captureDocumentationScreenshot(page, path, fullPage = false) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.screenshot({ path, type: 'jpeg', quality: 86, fullPage });
}
