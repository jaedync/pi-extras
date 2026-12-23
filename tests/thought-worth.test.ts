/** Which of the sentences a fast model left behind says most to someone who watches. */
import assert from "node:assert/strict";
import test from "node:test";
import { mostTelling, worth } from "../lib/tool-display/thought-worth.ts";

const FILLER = ["Let me check that again.", "Okay, that looks good to me so far.", "Hmm, let me think about this one.", "I think that's all of it, really."];
const PLAIN = "The list has a row for each of the files in the folder.";

test("a finding, a change of mind and a decision say more than a plain sentence, and that more than filler", () => {
	const telling = [
		"The bug is in the cache key, which leaves out the width.",
		"So the root cause is a timer that nobody clears.",
		"It turns out the second writer never takes the lock.",
		"Actually, the retry happens before the lock is released.",
		"Wait, the test passes even without the change.",
		"I'll move the check into the loader instead of the view.",
		"The simplest fix is to compare the two generations.",
		"I'm keeping the old order, since the readers depend on it.",
		"Inspection of the loader reveals two readers of one page.",
		"I'm checking the loader and concluding that both read one page.",
	];
	for (const sentence of telling) assert.ok(worth(sentence) > worth(PLAIN), sentence);
	for (const sentence of FILLER) assert.ok(worth(sentence) < worth(PLAIN), sentence);
});

test("a sentence that names a file, a function or a measure says more than the same one without", () => {
	assert.ok(worth("The width is read again in frame-cache.ts on each call.") > worth("The width is read again in that file on each call."));
	assert.ok(worth("The second call to readWidth takes longer than the first.") > worth("The second call to that takes longer than the first."));
	assert.ok(worth("The second call takes 40 ms longer than the first.") > worth("The second call takes longer than the first."));
});

test("a follow-up says less than the main step, and a line that leans on the one before less than one that stands alone", () => {
	assert.ok(worth("I'll move the check into the loader for all of them.") > worth("Then I'll move the check into the loader for all of them."));
	assert.ok(worth("I'll move the check into the loader for all of them.") > worth("I'll also move the check into the loader for all of them."));
	assert.ok(worth("It turns out the height is kept by the number of pages.") > worth("That explains why it only happens while the page loads."));
});

test("going to look at something is no decision yet", () => {
	const decision = "I'm keeping the old loader for the two other pages.";
	for (const look of ["I'm going to look at the old loader for the two other pages.", "I'll check the old loader for the two other pages next."]) assert.ok(worth(look) < worth(decision), look);
	assert.ok(worth("The split is no faster, so I'm rejecting it for this release.") > worth(PLAIN));
});

test("a step with its reason says more than the step alone", () => {
	assert.ok(worth("I'm reading the loader again, since the height comes from there.") > worth("I'm reading the loader again and then the height in there."));
});

test("a line that is code or a table says little, and so does a word or two", () => {
	for (const line of ["{ a: 1, b: [2, 3], c: () => x[0] };", "| 12 | 0.4 | -- | 93 | 1.1 |", "Good.", "Yes, exactly."]) assert.ok(worth(line) < worth(PLAIN), line);
});

test("the most telling sentence wins, and of equals the newest", () => {
	const bug = "The bug is in the cache key, which leaves out the width.";
	assert.equal(mostTelling([PLAIN, bug, PLAIN, FILLER[0]!]), 1);
	assert.equal(mostTelling([bug, PLAIN, bug, FILLER[0]!]), 2);
	assert.equal(mostTelling([PLAIN, PLAIN, PLAIN]), 2);
	assert.equal(mostTelling([]), -1);
});

test("in another language the newest sentence wins, however short the others are or what they look like", () => {
	const others = [
		["先检查缓存的世代编号是否与内存中的编号一致并且记录下来。", "然后重新读取最后一页。", "没有问题。"],
		["Das Problem ist, dass die Höhe vorher anders war.", "Also liegt der Fehler in der Liste mit den Zeilen.", "Danach kommt der Test."],
		["La altura se lee en height-cache.ts cada vez que cambia.", "Luego la lista se dibuja otra vez con las filas.", "Ahora la prueba."],
	];
	others.push(
		["Het probleem is dat de hoogte van de rij anders is dan eerst.", "De lijst is leeg of de rij is weg.", "Nu de test van de tabel."],
		["Problemet er at højden er en anden end før.", "Listen er tom og rækken er væk.", "Nu kommer testen af tabellen."],
		["Проблема в том, что высота строки не меняется в height-cache.ts.", "Список пуст и строка пропала.", "Теперь тест."],
	);
	for (const sentences of others) assert.equal(mostTelling(sentences), sentences.length - 1, sentences[0]);
});

test("terse English is English", () => {
	assert.equal(mostTelling(["Turns out readWidth never takes cache lock.", "Let me run tests again.", "Tests pass now, good."]), 0);
	assert.equal(mostTelling(["Turns out readWidth never takes cache lock.", "Tests pass here, good."]), 0, "also with none of its short words");
});

test("a curly apostrophe says the same as a straight one", () => {
	for (const said of ["I'll move the check into the loader instead.", "It doesn't match the other half of the key.", "Let's check the loader for the same thing.", "That's why the list is drawn two times here."]) assert.equal(worth(said.replaceAll("'", "\u2019")), worth(said), said);
	assert.ok(worth("I\u2019ll move the check into the loader for all of them.") > worth(PLAIN));
});

test("each kind of sentence counts for itself", () => {
	const more = (said: string, than: string) => assert.ok(worth(said) > worth(than), `${said} > ${than}`);
	more("The cause of the jump is one row that nobody counts.", "The place of the jump is one row that nobody counts.");
	more("But the list has a row for each of the files.", PLAIN);
	more("Next the list gets a row for each of the files.", "Later the list gets a row for each of the files.");
	more("The list has a row for each of the files.", "The list has a row for each of the files?");
	more("Wait, a row can also change its height.", "The row can still change its height then.");
});

test("a word that only looks like a sign is none", () => {
	assert.equal(worth("Waiting for the tests to finish on this machine."), worth("Staying for the tests to finish on this machine."));
	assert.ok(worth("Wait, let me check the loader once more for that.") <= worth(PLAIN));
	assert.ok(worth("There is no problem here that is worth a change now.") <= worth(PLAIN));
	assert.equal(worth("It isn't a bug, the row is drawn as it should be."), 0);
	assert.equal(worth("There is no real bug in there, the row is right."), 0);
	assert.equal(worth("So right now the lock is held by the second reader."), worth("So by now the lock is held by the second reader."));
	assert.ok(worth("No bug here, and the list is as it was before.") <= worth(PLAIN));
});

test("English that has the words do and os is not taken for another language", () => {
	const lines = ["The bug is in the cache key, which leaves out the width.", "Checks do run; os paths do work; retries do end; os calls do fail; os files do load; locks do hold."];
	assert.equal(mostTelling(lines), 0);
});
