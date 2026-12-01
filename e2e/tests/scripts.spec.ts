import { expect, test } from "@playwright/test";

/**
 * Custom scripts through the real UI, the real type checker and the real
 * sandbox. The script here uses no network and adds its repository PAUSED, so
 * nothing is ever cloned: what is under test is the path from the editor to a
 * row in the database and back out again.
 */

const REPO_URL = "https://github.com/amber-e2e/added-by-a-script";
const REPO_PATH = "amber-e2e/added-by-a-script";
const FRIEND = "friend-a@example.com";

const BROKEN = `/** @type {AmberScript} */
export default (mine, context) => ({ upsert: mine.map((repo) => repo.urll) });
`;

const ADDS = `/** @type {AmberScript} */
export default (mine, context) => {
  console.log("mine", mine.length, "dry", context.dryRun);
  return { upsert: [{ url: "${REPO_URL}", paused: true }] };
};
`;

const REMOVES = `/** @type {AmberScript} */
export default (mine) => ({ remove: mine.map((repo) => repo.url) });
`;

interface Row {
  id: number;
  path: string;
  state: string;
}

test("the admin writes a script, sees its dry run, runs it, and removal needs its switch", async ({
  page,
  request,
}) => {
  const repos = async (): Promise<Row[]> => {
    const response = await request.get(`/api/repos?q=${encodeURIComponent(REPO_PATH)}`);
    return ((await response.json()) as { rows: Row[] }).rows;
  };

  await page.goto("/scripts");
  await expect(page.getByRole("heading", { name: "Custom Scripts", exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: /New script|Write a script/ })
    .first()
    .click();

  const editor = page.getByTestId("script-editor");
  await expect(editor).toBeVisible();
  // The starter code is the template, and the reference describes the arguments.
  await expect(page.locator("#script-code")).toHaveValue(/export default/);
  await page.locator("#script-name").fill("E2E script");

  // A typo against the declared types refuses the save and says where.
  await page.locator("#script-code").fill(BROKEN);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toContainText("urll");
  await expect(editor).toContainText("2:");
  expect(((await (await request.get("/api/scripts")).json()) as { rows: unknown[] }).rows).toEqual(
    [],
  );

  // Fixed: it saves, and the save shows what a run would do without doing it.
  await page.locator("#script-code").fill(ADDS);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toContainText("Dry run: nothing was changed");
  await expect(editor).toContainText(REPO_URL);
  await expect(editor).toContainText("mine 0 dry true");
  expect(await repos()).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("editor-dry-run.png"), fullPage: true });
  // The footer's Close: the dialog's own X and any toast carry the same name.
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(editor).toBeHidden();

  // The list shows it, off the schedule and unable to remove, with its id.
  const card = page.locator('[data-testid^="script-"]').filter({ hasText: "E2E script" }).first();
  await expect(card.getByTestId("script-uid")).toHaveText(/^[a-z0-9]{12}$/);
  await expect(card.getByTestId("script-schedule")).toContainText("off");
  await page.screenshot({ path: test.info().outputPath("list.png"), fullPage: true });

  // Run now, for real.
  await card.getByRole("button", { name: "Run now" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Run now" }).click();
  await expect(page.getByRole("dialog").filter({ hasText: "Run of E2E script" })).toContainText(
    REPO_URL,
  );
  await page.screenshot({ path: test.info().outputPath("run-result.png"), fullPage: true });
  const added = await repos();
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({ path: REPO_PATH, state: "paused" });

  // The same script now wants to remove what it added. The switch is off, so
  // the list is ignored, in the dry run and in a real run alike.
  const scriptId = (
    (await (await request.get("/api/scripts")).json()) as { rows: { id: number }[] }
  ).rows[0]!.id;
  const saved = await request.patch(`/api/scripts/${String(scriptId)}`, {
    data: { code: REMOVES },
  });
  expect(saved.ok()).toBe(true);
  expect(
    ((await saved.json()) as { check: { run: { plan: { removeIgnored: number } } } }).check.run.plan
      .removeIgnored,
  ).toBe(1);
  await request.post(`/api/scripts/${String(scriptId)}/run`, { data: {} });
  expect(await repos()).toHaveLength(1);

  // Switched on in the editor, the next run deletes it.
  await page.reload();
  await page
    .locator('[data-testid^="script-"]')
    .filter({ hasText: "E2E script" })
    .first()
    .getByRole("button", { name: "Edit" })
    .click();
  await page.locator("#script-remove-enabled").click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("script-editor")).toContainText(REPO_URL);
  await page.screenshot({ path: test.info().outputPath("editor-remove.png"), fullPage: true });
  expect(await repos()).toHaveLength(1);
  const ran = await request.post(`/api/scripts/${String(scriptId)}/run`, { data: {} });
  expect(((await ran.json()) as { applied: { removed: number } }).applied.removed).toBe(1);
  expect(await repos()).toEqual([]);

  // Nobody but the admin gets any of it.
  const friend = { "X-Amber-Insecure-User": FRIEND };
  expect((await request.get("/api/scripts", { headers: friend })).status()).toBe(403);
  expect(
    (
      await request.post(`/api/scripts/${String(scriptId)}/run`, { headers: friend, data: {} })
    ).status(),
  ).toBe(403);

  const removed = await request.delete(`/api/scripts/${String(scriptId)}`);
  expect(removed.status()).toBe(204);
});
