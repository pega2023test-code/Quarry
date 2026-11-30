import { describe, expect, it } from "vitest";
import { buildConnectionAlertEmail, connectionTitle } from "./connectionAlertEmail";

const claude = { kind: "ai", provider: "anthropic", accountLabel: "team@example.com", reason: "Stopped working: Provider responded 401 (found by the hourly check, 3 times in a row)" };
const gpt = { kind: "ai", provider: "openai", accountLabel: "OpenAI", reason: "Stopped working: Provider responded 401 (found by the hourly check, 3 times in a row)" };

describe("connectionTitle", () => {
  it("names the provider and the account", () => expect(connectionTitle(claude)).toBe("Anthropic (team@example.com)"));
  it("does not repeat the provider when the label is the same", () => expect(connectionTitle(gpt)).toBe("OpenAI"));
  it("falls back to the raw provider id for one it does not know", () => expect(connectionTitle({ ...claude, provider: "newprov", accountLabel: null })).toBe("newprov"));
});

describe("buildConnectionAlertEmail", () => {
  it("one connection: a specific subject, what happened, what it affects, how to fix", () => {
    const m = buildConnectionAlertEmail({ orgName: "Acme", connections: [claude], openUrl: "https://app.example/organization" });
    expect(m.subject).toBe("Quarry: your Anthropic connection needs reconnecting");
    for (const body of [m.html, m.text]) {
      expect(body).toContain("team@example.com");
      expect(body).toContain("Provider responded 401");
      expect(body).toContain("AI features will not work");
      expect(body).toContain("Acme");
    }
    expect(m.html).toContain('href="https://app.example/organization"');
    expect(m.text).toContain("https://app.example/organization");
  });

  it("several connections go in one email", () => {
    const m = buildConnectionAlertEmail({ orgName: "Acme", connections: [claude, gpt] });
    expect(m.subject).toBe("Quarry: 2 connections need reconnecting (Acme)");
    expect(m.text).toContain("AI: Anthropic (team@example.com)");
  });

  it("has no button when it does not know the app's address", () => {
    const m = buildConnectionAlertEmail({ orgName: "Acme", connections: [claude] });
    expect(m.html).not.toContain("<a ");
    expect(m.text).not.toContain("Open Organization:");
  });

  it("escapes provider error text so it cannot inject markup", () => {
    const m = buildConnectionAlertEmail({
      orgName: "Acme <b>",
      connections: [{ ...claude, reason: 'bad <script>alert("x")</script> & more', accountLabel: "a<i>@x.com" }],
      openUrl: 'https://app.example/"onmouseover="x',
    });
    expect(m.html).not.toContain("<script>");
    expect(m.html).not.toContain("<i>");
    expect(m.html).toContain("&lt;script&gt;");
    expect(m.html).not.toContain('href="https://app.example/"onmouseover');
  });

  it("shortens a very long error and says something when there is none", () => {
    const long = buildConnectionAlertEmail({ orgName: "E", connections: [{ ...claude, reason: "x".repeat(900) }] });
    expect(long.text.length).toBeLessThan(1500);
    expect(buildConnectionAlertEmail({ orgName: "E", connections: [{ ...claude, reason: null }] }).text).toContain("rejected the saved credentials");
  });
});
