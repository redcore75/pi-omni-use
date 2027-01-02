/** 모델이 읽는 안내. 유형마다 800토큰 이하 */
export const WEB = `How to test a web page:
- The start page is opened again before each case, unless the case depends on another one. Do not rely on what an earlier case left behind.
- A field can already have a value. type adds after it. To replace it, use key primary+a with the elementId of this field, then type. Check all values before you submit. If a wrong value was sent because of your own input, do the steps again instead of using FAIL.
- Wait for content with cu_wait element_visible, not with a fixed duration.
- Judge by what a user can see. Also read webErrors: a page that looks fine but reports a new javascript, http, network or cors error during the steps is a FAIL if the error belongs to this feature. Write its kind and URL in actual.
- cancelled errors are usually caused by leaving the page. Alone they are not a FAIL. A cors or network error does not prove that the server ignored the request.
- After a submit, check the result once. Never submit again because nothing seems to happen. Look first.
- For input rules, try the limit itself and one step outside it, an empty value and a wrong format. The page must explain the problem and must not save it.
- Good cases include: the main path, wrong input, going back and reloading halfway, a page that needs login opened without it, and saved data still there after reload.
- If a login page appears and the user has not logged in, use BLOCKED. Never type a password or a one-time code.
- If the page leaves the registered site, go back. Services of other companies are not under test.`
