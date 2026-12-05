// @vitest-environment jsdom
import type { ClipboardResult } from '@herdr-mobile/protocol';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipboardButton } from './Clipboard';

let answers: Array<{ status: number; body: ClipboardResult }>;
let gets: string[];
let copied: string | null;

beforeEach(() => {
  answers = [];
  gets = [];
  copied = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      gets.push(url);
      const a = answers.shift() ?? { status: 200, body: { empty: true } };
      return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
    }),
  );
  // Plain HTTP on a phone: the copy goes through execCommand on a hidden textarea.
  vi.stubGlobal('isSecureContext', false);
  document.execCommand = vi.fn(() => {
    const ta = document.activeElement as HTMLTextAreaElement;
    copied = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    return true;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = () => {
  render(<ClipboardButton />);
  fireEvent.click(screen.getByRole('button', { name: 'Laptop clipboard' }));
  return screen.getByRole('dialog', { name: 'Laptop clipboard' });
};
const copyButton = () => screen.getByRole('button', { name: /Copy to this phone|Copied/ });

describe('Laptop clipboard sheet', () => {
  it('shows the text and bytes; Copy puts it on the phone with "Copied"', async () => {
    answers.push({ status: 200, body: { text: 'git push origin main\nsecond line', bytes: 32 } });
    const dialog = open();
    expect(dialog.textContent).toContain('Reading the clipboard');
    expect(copyButton()).toHaveProperty('disabled', true);
    await waitFor(() => expect(dialog.querySelector('.clip-text')?.textContent).toBe('git push origin main\nsecond line'));
    expect(gets).toEqual(['/api/clipboard']);
    expect(dialog.textContent).toContain('32 bytes');
    fireEvent.click(copyButton());
    // Copied inside the tap, before any await.
    expect(copied).toBe('git push origin main\nsecond line');
    await waitFor(() => expect(copyButton().textContent?.trim()).toBe('Copied'));
  });

  it('empty, no text, an error, a truncated one; Refresh reads again', async () => {
    answers.push(
      { status: 200, body: { empty: true } },
      { status: 200, body: { error: 'The clipboard holds no text' } },
      { status: 503, body: { error: 'The clipboard took too long to answer' } },
      { status: 200, body: { text: 'x'.repeat(2048), bytes: 2048, truncated: true } },
    );
    const dialog = open();
    const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('The laptop’s clipboard is empty.'));
    expect(copyButton()).toHaveProperty('disabled', true);
    refresh();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('The clipboard holds no text'));
    expect(screen.getByRole('status').className).toContain('clip-bad');
    refresh();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('The clipboard took too long to answer'));
    refresh();
    await waitFor(() => expect(dialog.textContent).toContain('2,048 bytes (2.0 KB) · truncated to the first 1 MB'));
    expect(copyButton()).toHaveProperty('disabled', false);
    expect(gets).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
