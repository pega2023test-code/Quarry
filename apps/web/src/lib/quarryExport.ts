"use client";
import { ApiError } from "@/lib/apiClient";
import { createClient } from "@/lib/supabase/client";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

/** Asks the API for a file and saves it. The API streams the bytes, so this is a download, not a JSON call. */
export async function downloadExport(jobId: string, kind: "csv" | "xlsx"): Promise<void> {
  const {
    data: { session },
  } = await createClient().auth.getSession();
  const res = await fetch(`${API_URL}/v1/quarry/jobs/${jobId}/exports`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}) },
    body: JSON.stringify({ kind }),
  });
  if (!res.ok) {
    let message = "We couldn't prepare the file. Please try again.";
    try {
      const body = (await res.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      // Keep the plain default above.
    }
    throw new ApiError(res.status, { message });
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `quarry-${jobId.slice(0, 8)}.${kind}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
