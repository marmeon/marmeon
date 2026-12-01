import type { PageProps } from '@marmeon/http';
import { Head, Link, useForm } from '@marmeon/react';
import type { ShowQueueRunsLabController } from '../controllers/QueueLabController.ts';

/** Starts a batch or a flow of word counts, one job for each line, and lists the user's own runs. */
export default function QueueRuns({ runs }: PageProps<ShowQueueRunsLabController>) {
  const form = useForm({ text: '' });
  return (
    <main>
      <Head title="Batches and flows" />
      <h1>Count the words of every line</h1>
      <form onSubmit={(event) => event.preventDefault()}>
        <label htmlFor="text">Text, one job for each line</label>
        <textarea id="text" name="text" value={form.data.text} onChange={(event) => form.set('text', event.target.value)} />
        {form.errors.text && <small role="alert">{form.errors.text}</small>}
        <button type="button" disabled={form.processing} onClick={() => void form.post('/lab/queue/batches')}>
          Start a batch
        </button>
        <button type="button" disabled={form.processing} onClick={() => void form.post('/lab/queue/flows')}>
          Start a flow
        </button>
      </form>
      <ul>
        {runs.map((run) => (
          <li key={run.id}>
            <Link href={`/lab/queue/${run.id}`}>
              A {run.kind} {run.id}
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
