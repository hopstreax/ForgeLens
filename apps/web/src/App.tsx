import { Bug, FlaskConical, SearchCheck } from 'lucide-react';

interface WorkflowPlaceholder {
  title: string;
  description: string;
  status: string;
  icon: typeof FlaskConical;
}

const PLANNED_WORKFLOWS: WorkflowPlaceholder[] = [
  {
    title: 'Failed Test Investigation',
    description:
      'Trace failing assertions, stack traces, and commit-pinned symbol graphs to isolate root causes.',
    status: 'Planned — Milestone 1+',
    icon: FlaskConical,
  },
  {
    title: 'Bug Report Investigation',
    description:
      'Map reported symptoms to deterministic code paths and verifiable reproduction hypotheses.',
    status: 'Planned — Milestone 1+',
    icon: Bug,
  },
];

export function App() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-2.5">
            <SearchCheck className="h-6 w-6 text-primary" />
            <span className="text-lg font-semibold tracking-tight">ForgeLens</span>
          </div>
          <span className="rounded-full border border-border bg-muted px-3 py-1 text-xs font-medium text-muted-foreground">
            Milestone 0 · Foundation
          </span>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-12">
        <section className="space-y-3">
          <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
            From a bug report to an evidence-backed engineering investigation.
          </h1>
          <p className="max-w-2xl text-base text-muted-foreground">
            Deterministic analysis establishes facts. AI assists interpretation and hypothesis
            generation.
          </p>
        </section>

        <section className="mt-10 grid gap-6 sm:grid-cols-2">
          {PLANNED_WORKFLOWS.map((workflow) => {
            const Icon = workflow.icon;
            return (
              <div
                key={workflow.title}
                className="rounded-lg border border-border bg-card p-6 shadow-sm"
              >
                <div className="flex items-center gap-3">
                  <div className="rounded-md bg-muted p-2 text-primary">
                    <Icon className="h-5 w-5" />
                  </div>
                  <h2 className="text-lg font-semibold">{workflow.title}</h2>
                </div>
                <p className="mt-3 text-sm text-muted-foreground">{workflow.description}</p>
                <p className="mt-4 text-xs font-medium text-muted-foreground">{workflow.status}</p>
              </div>
            );
          })}
        </section>
      </main>
    </div>
  );
}
