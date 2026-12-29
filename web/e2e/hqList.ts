/** HQ's conversation list since #2850: a sidebar that starts collapsed, and on a phone a drawer the
 *  top bar's button opens. Opens it when it is closed, and answers the list. */
import type { Locator, Page } from "@playwright/test";

export async function openHqList(page: Page): Promise<Locator> {
  const list = page.getByTestId("hq-list");
  const opener = page.getByTestId("hq-list-open").or(page.getByTestId("hq-list-toggle"));
  await list.or(opener).first().waitFor();
  if (!(await list.isVisible())) await opener.click();
  await list.waitFor();
  return list;
}
