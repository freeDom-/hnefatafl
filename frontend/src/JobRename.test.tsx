import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JobRenameDialog from './JobRenameDialog';
import ModelRenameDialog from './ModelRenameDialog';
import Training from './Training';
import type { Job, Ruleset } from './types';
import { notify } from './notifications';

const rules: Ruleset[] = [
  { id: 'brandubh', name: 'Brandubh', size: 7, description: '', rules_markdown: '' },
];

const job: Job = {
  id: 'a'.repeat(32),
  status: 'completed',
  kind: 'train',
  execution: 'local',
  config: { ruleset: 'brandubh', model_name: 'Original name', iterations: 5 },
  progress: {},
  created_at: '2026-10-21T08:00:00Z',
};

const json = (value: unknown, ok = true) =>
  Promise.resolve({ ok, json: async () => value } as Response);

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function show(fetcher: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetcher);
  return render(
    <Training rulesets={rules} models={[]} onError={vi.fn()} onModelsChanged={vi.fn()} />,
  );
}

const openRename = async () => {
  const button = await screen.findByRole('button', { name: 'Rename job' });
  fireEvent.click(button);
  return within(screen.getByRole('dialog', { name: 'Rename training job' }));
};

describe('training job rename', () => {
  it('prepopulates the current name and persists an edit without a page reload', async () => {
    let current = job;
    const fetcher = vi.fn((path: string, init?: RequestInit) => {
      if (path === `/api/training/jobs/${job.id}` && init?.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).toEqual({ name: 'Raven campaign' });
        current = { ...job, name: 'Raven campaign' };
        return json(current);
      }
      if (path.split('?')[0] === '/api/training/jobs') return json([current]);
      return json([]);
    });
    show(fetcher);
    const dialog = await openRename();
    const input = dialog.getByLabelText('Job name') as HTMLInputElement;
    expect(input.value).toBe('Original name');
    fireEvent.change(input, { target: { value: '  Raven campaign  ' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save name' }));
    await waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(
        `/api/training/jobs/${job.id}`,
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    // The dashboard heading refreshes from the response without remounting the app.
    await waitFor(() => expect(screen.getAllByText('Raven campaign').length).toBeGreaterThan(0));
    expect(screen.queryByRole('dialog', { name: 'Rename training job' })).not.toBeInTheDocument();
  });

  it('cancels without sending a request', async () => {
    const fetcher = vi.fn((path: string, _init?: RequestInit) =>
      path.split('?')[0] === '/api/training/jobs' ? json([job]) : json([]),
    );
    show(fetcher);
    const dialog = await openRename();
    fireEvent.change(dialog.getByLabelText('Job name'), { target: { value: 'Discarded' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('keeps the entered text and reports a failure through the shared notification layer', async () => {
    const error = vi.spyOn(notify, 'error');
    const fetcher = vi.fn((path: string, init?: RequestInit) => {
      if (path === `/api/training/jobs/${job.id}` && init?.method === 'PATCH')
        return json({ detail: 'Training job names must contain 1–100 characters.' }, false);
      if (path.split('?')[0] === '/api/training/jobs') return json([job]);
      return json([]);
    });
    show(fetcher);
    const dialog = await openRename();
    const input = dialog.getByLabelText('Job name') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Will fail' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(input.value).toBe('Will fail');
    expect(screen.getByRole('dialog', { name: 'Rename training job' })).toBeInTheDocument();
  });
});

describe.each(['job', 'model'])('%s rename dialog', (kind) => {
  function mount() {
    const onClose = vi.fn();
    const onRenamed = vi.fn();
    const model = { id: 'stable', name: 'Original', ruleset: 'brandubh' };
    render(
      kind === 'job' ? (
        <JobRenameDialog job={job} onClose={onClose} onRenamed={onRenamed} />
      ) : (
        <ModelRenameDialog model={model} onClose={onClose} onRenamed={onRenamed} />
      ),
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');
    return { onClose, onRenamed, input, form: input.form! };
  }

  it('accepts one trimmed PATCH and blocks dismissal until it completes', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetcher = vi.fn(() => pending);
    vi.stubGlobal('fetch', fetcher);
    const { input, form, onClose, onRenamed } = mount();
    expect(input.maxLength).toBe(100);
    for (const value of ['', '   ', 'a'.repeat(101)]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.submit(form);
    }
    expect(fetcher).not.toHaveBeenCalled();
    const name = 'a'.repeat(100);
    fireEvent.change(input, { target: { value: ' ' + name + ' ' } });
    const dialog = screen.getByRole('dialog');
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const close = screen.getByRole('button', { name: /Close rename/ });
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
      fireEvent(dialog, new Event('cancel', { cancelable: true }));
      fireEvent.click(cancel);
      fireEvent.click(close);
    });
    expect(input).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(close).toBeDisabled();
    expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(onRenamed).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      kind === 'job' ? `/api/training/jobs/${job.id}` : '/api/models/stable',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name }) }),
    );
    const updated = { ...job, name };
    finish(await json(updated));
    await waitFor(() => expect(input).toBeEnabled());
    expect(onRenamed.mock.calls).toEqual(kind === 'job' ? [[updated]] : [[]]);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('preserves the input on failure and permits retry', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(await json(job));
    vi.stubGlobal('fetch', fetcher);
    const { input, form, onRenamed } = mount();
    fireEvent.change(input, { target: { value: ' Retry ' } });
    fireEvent.submit(form);
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue(' Retry ');
    expect(onRenamed).not.toHaveBeenCalled();
    fireEvent.submit(form);
    await waitFor(() => expect(onRenamed).toHaveBeenCalledOnce());
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
