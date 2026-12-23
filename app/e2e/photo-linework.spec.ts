import { test, expect, createAccount, fakeHash, openCreateForm } from './fixtures';
import { E2E_BASE_URL } from '../playwright.config';

// Photo → linework: the headline feature. API-level tests use the placeholder
// provider so they run with no OpenAI/fal key (the e2e server unsets both). A UI
// test drives the segmented control + source-dropzone gating. We never call
// openai/fal here — there are no keys in the test env.

// A tiny but valid 1×1 PNG used as the photo-mode source image.
const PNG_1X1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAYBpfZFQAAAAABJRU5ErkJggg==';
const PNG_1X1_DATA_URL = `data:image/png;base64,${PNG_1X1_B64}`;

test.describe('photo → linework', () => {
  test('placeholder simulates photo mode and tags the result', async ({ request }) => {
    await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('photo-tag')}`);
    const res = await request.post(`${E2E_BASE_URL}/api/generate`, {
      data: {
        prompt: 'convert into clean tattoo linework',
        widthCm: 10,
        heightCm: 10,
        provider: 'placeholder',
        mode: 'photo',
        references: [PNG_1X1_DATA_URL],
      },
    });
    expect(res.status()).toBe(200);
    const json = (await res.json()) as { results: Array<{ provider: string }> };
    expect(json.results.length).toBeGreaterThan(0);
    expect(json.results[0].provider).toBe('placeholder');
  });

  test('photo mode without a source image is rejected with 400', async ({ request }) => {
    await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('photo-nosrc')}`);
    const res = await request.post(`${E2E_BASE_URL}/api/generate`, {
      data: {
        prompt: 'convert into clean tattoo linework',
        widthCm: 10,
        heightCm: 10,
        provider: 'placeholder',
        mode: 'photo',
      },
    });
    expect(res.status()).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('source image');
  });

  test('photo segment shows the dropzone and gates the convert button', async ({
    freshPage: page,
  }) => {
    await createAccount(page);
    await openCreateForm(page);

    // Switch to photo → linework mode.
    await page.getByRole('tab', { name: 'photo → linework' }).click();

    // The source dropzone appears and the convert button is disabled until a
    // photo is attached.
    await expect(page.getByTestId('photo-dropzone')).toBeVisible();
    const convertBtn = page.getByRole('button', { name: 'convert photo' });
    await expect(convertBtn).toBeDisabled();

    // Attach a source photo (a valid 1×1 PNG buffer).
    await page.getByTestId('photo-source-input').setInputFiles({
      name: 'source.png',
      mimeType: 'image/png',
      buffer: Buffer.from(PNG_1X1_B64, 'base64'),
    });

    // Once a photo is attached, the button enables.
    await expect(convertBtn).toBeEnabled();
  });
});
