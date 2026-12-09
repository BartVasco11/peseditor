import { expect, test } from '@playwright/test';

test('guest can generate and view a real image on production', async ({ page }) => {
  test.setTimeout(240_000);

  const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? 'https://peseditor.vercel.app';
  const prompt =
    'Create an image of one classic red football centered on a clean pure white background. Generate an image artifact, not a text description.';

  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });

  // The app redirects unauthenticated visitors through its guest sign-in route.
  await expect(page.getByTestId('multimodal-input')).toBeVisible({
    timeout: 60_000,
  });

  const chatResponsePromise = page.waitForResponse(
    (response) =>
      response.url().includes('/api/chat') &&
      response.request().method() === 'POST',
    { timeout: 180_000 },
  );

  await page.getByTestId('multimodal-input').fill(prompt);
  await page.getByTestId('send-button').click();

  const chatResponse = await chatResponsePromise;
  expect(chatResponse.status()).toBe(200);
  await chatResponse.finished();

  const generatedImage = page.locator('img[src^="data:image/jpeg;base64,"]');
  await expect(generatedImage).toBeVisible({ timeout: 150_000 });

  await expect
    .poll(
      async () =>
        generatedImage.evaluate((image: HTMLImageElement) => ({
          loaded: image.complete && image.naturalWidth > 0,
          width: image.naturalWidth,
          height: image.naturalHeight,
          sourceLength: image.src.length,
          hasJpegSignature: image.src.startsWith('data:image/jpeg;base64,/9j/'),
        })),
      { timeout: 60_000 },
    )
    .toMatchObject({
      loaded: true,
      hasJpegSignature: true,
    });

  const imageDetails = await generatedImage.evaluate((image: HTMLImageElement) => ({
    width: image.naturalWidth,
    height: image.naturalHeight,
    sourceLength: image.src.length,
  }));

  expect(imageDetails.width).toBeGreaterThanOrEqual(256);
  expect(imageDetails.height).toBeGreaterThanOrEqual(256);
  expect(imageDetails.sourceLength).toBeGreaterThan(1_000);
});
