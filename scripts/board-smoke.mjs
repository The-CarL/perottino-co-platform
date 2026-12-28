import assert from 'node:assert/strict';

export async function checkBoard({page,nav,chief}) {
  await nav(page,'board');
  const button = name => page.getByRole('button',{name,exact:true});
  const card = page.locator('.board-card').filter({hasText:'Check preview'});
  await button('New epic').click();
  await page.getByLabel('Epic title').fill('Launch');
  await button('Create epic').click();
  await button('New task').click();
  await page.getByLabel('Task title').fill('Check preview');
  await page.getByRole('dialog').getByLabel('Assignee').selectOption(chief.id);
  await button('Create task').click();
  await card.click();
  await button('Add comment').click();
  await page.getByLabel('Comment',{exact:true}).fill('Check the deployed URL');
  await button('Post comment').click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await card.click();
  await page.getByText('Check the deployed URL').waitFor();
  await button('Edit task').click();
  await page.getByRole('dialog').getByLabel('Status').selectOption('In Progress');
  await button('Save changes').click();
  await page.locator('.board-column[aria-label="In Progress"] .board-card').waitFor();

  // Send the same text by hand. Only the server-generated notice gets a badge.
  await nav(page,'messages');
  await page.locator('#conversation-list').getByRole('button',{name:chief.name,exact:true}).click();
  const label = 'Automated · Board assignment';
  const notice = page.locator('#timeline .own').filter({has:page.getByText(label,{exact:true})});
  await notice.getByRole('button',{name:'Delivery'}).waitFor();
  assert.match(await notice.locator('header').innerText(),/^Owner/);
  const text = await notice.locator('.bubble').innerText();
  await page.locator('#messageText').fill(text);
  await page.locator('#send').click();
  const twins = page.locator('#timeline .own').filter({hasText:text});
  await twins.nth(1).waitFor();
  assert.equal(await twins.nth(1).locator('.automation').count(),0);
  await nav(page,'chat');
  const cards = page.locator('.feed-message').filter({hasText:text});
  await cards.nth(1).waitFor();
  assert.deepEqual(await cards.locator('.automation').allTextContents(),[label]);
}

export async function checkBoardMobile({page,nav}) {
  await nav(page,'board');
  await page.getByLabel('Status',{exact:true}).selectOption('In Progress');
  await page.locator('.board-column:only-child .board-card').waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await page.locator('.board-card').click();
  await page.getByText('Check the deployed URL').waitFor();
  assert.equal(await page.locator('.board-history li').count(),3);
  await page.keyboard.press('Escape');
}
