/** 모델이 읽는 안내. 유형마다 800토큰 이하 */
export const DESKTOP = `How to test a desktop app:
- First make sure the right window is active and empty or in the state the steps ask for. If the app is closed, use open_app.
- An earlier case may have left values behind. Bring the app to the start state of this case first, for example with its clear or undo command. A different start value alone is not a FAIL: compare the change from before to after.
- Before each action, know which change you expect. If nothing changes, find out why before the next action.
- Menus and dialogs can be separate windows. Look at otherWindows and use focus_window.
- Text shown in a field is not proof that it was saved. Close and open the document again, or read the title and the file list.
- When you type Korean, compare the whole value with what you typed.
- Good cases include: start and close, the main job from start to end, menu and shortcut giving the same result, open and save, the warning about unsaved changes, and a clear message for wrong input.
- Do not overwrite or delete documents that were there before the test. Use new names.
- At the end of a case, close dialogs and undo unfinished changes so that the next case starts clean.`
