import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusSteps } from "./StatusSteps";
import { PageState } from "./ui";

const view = (props: Partial<Parameters<typeof PageState<string[]>>[0]>) =>
  render(<PageState<string[]> data={null} loading={false} error={null} empty={(d) => d.length === 0}
    emptyText="Nothing yet" {...props}>{(d) => <ul>{d.map((x) => <li key={x}>{x}</li>)}</ul>}</PageState>);

describe("PageState", () => {
  it("shows loading first", () => {
    view({ loading: true, loadingText: "Loading orders…" });
    expect(screen.getByRole("status").textContent).toContain("Loading orders…");
  });
  it("shows an error with its code and a retry button", () => {
    view({ error: { error: "NETWORK_ERROR", message: "offline", status: 0 }, onRetry: () => {} });
    expect(screen.getByRole("alert").textContent).toContain("NETWORK_ERROR");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
  it("shows the empty state", () => {
    view({ data: [] });
    expect(screen.getByText("Nothing yet")).toBeTruthy();
  });
  it("renders data, and keeps it when a later refresh fails", () => {
    view({ data: ["a", "b"], error: { error: "TIMEOUT", message: "", status: 0 } });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("StatusSteps", () => {
  const states = () => screen.getAllByRole("listitem").map((li) => li.className.replace("step step-", ""));
  it("marks completed steps", () => {
    render(<StatusSteps status="ALLOCATED" />);
    expect(states()).toEqual(["done", "done", "current", "todo"]);
  });
  it("never shows an unknown payment as paid", () => {
    render(<StatusSteps status="PAYMENT_UNKNOWN" />);
    expect(states()).toEqual(["warn", "todo", "todo", "todo"]);
    expect(screen.getByText("Verifying payment")).toBeTruthy();
  });
  it("shows a declined payment as failed", () => {
    render(<StatusSteps status="PAYMENT_DECLINED" />);
    expect(states()[0]).toBe("bad");
  });
});
