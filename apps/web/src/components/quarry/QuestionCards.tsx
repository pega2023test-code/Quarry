"use client";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/apiClient";
import type { QuarryQuestion } from "@/lib/quarry";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

/** The few questions Quarry asked, one card each. Answers are optional: a blank one means "no preference". */
export function QuestionCards({ jobId, questions, onDone }: { jobId: string; questions: QuarryQuestion[]; onDone: () => void }) {
  const open = questions.filter((q) => !q.answer);
  const current = open.length ? open : questions;
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    try {
      await apiFetch(`/v1/quarry/jobs/${jobId}/answers`, {
        method: "POST",
        body: JSON.stringify({ answers: current.map((q) => ({ questionId: q.id, answer: answers[q.id] ?? "" })) }),
        notify: false,
      });
      onDone();
    } catch {
      // apiFetch already showed the reason.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">A couple of quick questions so the search is aimed well. Skip any you do not mind.</p>
      {current.map((q) => (
        <Card key={q.id}>
          <CardContent className="flex flex-col gap-3 p-5">
            <label htmlFor={`q-${q.id}`} className="text-sm font-medium text-foreground">
              {q.question}
            </label>
            {q.options && q.options.length > 0 && (
              <div className="flex flex-wrap gap-2" role="group" aria-label="Suggested answers">
                {q.options.map((o) => (
                  <button
                    key={o}
                    type="button"
                    onClick={() => setAnswers((a) => ({ ...a, [q.id]: o }))}
                    aria-pressed={answers[q.id] === o}
                    className={`rounded-full border px-3 py-1.5 text-sm transition-colors [@media(pointer:coarse)]:min-h-11 ${answers[q.id] === o ? "border-primary bg-primary/15 text-primary-ink" : "border-border bg-background text-foreground hover:bg-accent"}`}
                  >
                    {o}
                  </button>
                ))}
              </div>
            )}
            <Input id={`q-${q.id}`} value={answers[q.id] ?? ""} maxLength={1000} onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))} placeholder="Type your own answer" />
          </CardContent>
        </Card>
      ))}
      <div>
        <Button onClick={submit} disabled={busy}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          Continue
        </Button>
      </div>
    </div>
  );
}
