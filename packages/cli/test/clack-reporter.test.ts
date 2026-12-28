import { beforeEach, describe, expect, it, vi } from 'vitest';

const spinner = { start: vi.fn(), stop: vi.fn(), clear: vi.fn() };
vi.mock('@clack/prompts', () => ({ spinner: () => spinner, log: {} }));

const { createClackReporter } = await import('../src/ui/clack-prompter.ts');

describe('the reporter spinner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('goes away when it ends without words, so no empty line stays behind', () => {
    const progress = createClackReporter().spinner();
    progress.start('Reading…');
    progress.stop();
    expect(spinner.clear).toHaveBeenCalledOnce();
    expect(spinner.stop).not.toHaveBeenCalled();
  });

  it('ends with its words when there are some', () => {
    const progress = createClackReporter().spinner();
    progress.start('Reading…');
    progress.stop('Read.');
    expect(spinner.stop).toHaveBeenCalledWith('Read.');
    expect(spinner.clear).not.toHaveBeenCalled();
  });
});
