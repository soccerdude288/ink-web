// Vision-LLM enrichment for AI flash references.
//
// gpt-image-1 doesn't take image conditioning, so when the user attaches
// reference photos in the Flash drawer we send them to gpt-4o-mini first
// and ask for a one-sentence description focused on tattoo-style cues
// (linework, shading, motifs). Those descriptions are stitched into the
// prompt, giving the image model a textual representation of the visual
// vibe the user is going for.
//
// Cheap (~$0.001 per reference) and works without changing the image
// provider.

type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

const SYSTEM_PROMPT = `You describe tattoo reference images for use as prompt context.
In ONE concrete sentence per image, name:
  - linework quality (e.g. "single-needle fine line", "bold sumi outline", "stippled dotwork")
  - shading technique if any (e.g. "soft greywash", "solid black fill", "no shading")
  - dominant motif(s) (e.g. "peony in full bloom", "koi swimming upward")
  - any standout aesthetic notes (negative space, traditional / illustrative, etc).
Be terse. No preamble. No filler. No invented details — only what's clearly visible.`;

/**
 * Convert references (received as base64 data URLs) into
 * descriptive sentences via gpt-4o-mini. Returns one string per input,
 * preserving order. Failures yield empty strings so callers can ignore.
 */
export async function describeReferences(
  references: string[],
  apiKey: string,
): Promise<string[]> {
  if (references.length === 0) return [];

  // One call per reference keeps the model focused and lets failures fail
  // independently. The vision model is cheap enough that parallel calls
  // are fine for up to 6 references.
  const calls = references.map(async (dataUrl): Promise<string> => {
    const body = {
      model: 'gpt-4o-mini',
      max_tokens: 80,
      temperature: 0.2,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Describe this tattoo reference image in one sentence.',
            },
            { type: 'image_url', image_url: { url: dataUrl } },
          ] satisfies ContentPart[],
        },
      ],
    };
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) return '';
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return (json.choices?.[0]?.message?.content ?? '').trim();
    } catch {
      return '';
    }
  });

  return Promise.all(calls);
}

/**
 * Glue helper: enrich a base prompt with reference descriptions. Stitches
 * the non-empty descriptions into a single "Inspired by:" clause appended
 * to the prompt. No-op when there are no descriptions.
 */
export function withReferenceEnrichment(
  basePrompt: string,
  descriptions: string[],
): string {
  const clean = descriptions.map((d) => d.trim()).filter(Boolean);
  if (clean.length === 0) return basePrompt;
  const joined = clean.map((d) => `(${d})`).join('; ');
  return `${basePrompt}\n\nInspired by reference images: ${joined}`;
}
