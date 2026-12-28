// Greeting the right person, and CC addresses copied from the post. Plain code, no AI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ccFromPost, cleanCc, nameFitsAddress, whoToGreet, fixGreeting } from "../lib/recipients.js";
import { buildMimeMessage } from "../lib/gmail.js";

test("a name is used only when it fits the address", () => {
  for (const [name, to] of [
    ["Asha Rao", "asha.rao@x.com"], ["Asha Rao", "asha@x.com"], ["Asha Rao", "arao@x.com"], ["Asha Rao", "a.rao@x.com"],
    ["Asha Rao", "asharao318949@gmail.com"], ["Asha Rao", "ashar@x.com"], ["Aarav Jha", "arav@x.com"], ["Miihir Shah", "mihir@x.com"],
    ["Dr. Asha Rao — Acme", "asha_hr@x.com"], ["Shrushtee M", "shrush@x.com"], ["José Díaz", "jose@x.com"]
  ]) assert.ok(nameFitsAddress(name, to), `${name} ↔ ${to}`);
  for (const [name, to] of [
    ["Asha Rao", "hr@x.com"], ["Asha Rao", "jobs@x.com"], ["Asha Rao", "nikita@x.com"], ["Asha Rao", "vikram.rao@x.com"], ["Asha Rao", "vrao@x.com"],
    ["Raj Mehta", "rajat.garg@x.com"], ["Bharath R. — Acme", "recruitment@x.com"], ["", "asha@x.com"], [null, "asha@x.com"], ["Asha Rao", ""]
  ]) assert.ok(!nameFitsAddress(name, to), `${name} ✗ ${to}`);
});

test("who to greet: the person, else the team", () => {
  assert.equal(whoToGreet({ recruiter: "Asha Rao", company: "Acme", to: "asha@acme.com" }), "Asha");
  assert.equal(whoToGreet({ recruiter: "Asha Rao", company: "Acme Energy Private Limited", to: "hr@acme.com" }), "Team Acme Energy");
  assert.equal(whoToGreet({ recruiter: "Asha Rao", company: null, to: "hr@acme.com" }), "Team");
  assert.equal(whoToGreet({ recruiter: "Asha Rao", company: "Acme", to: "" }), "Asha", "no address yet: the poster is all we know");
});

test("a wrong greeting is corrected; a right or neutral one is left alone", () => {
  const who = { recruiter: "Bharath R. — Acme", company: "Acme", to: "jobs@acme.com" };
  const fix = (line, extra) => fixGreeting(`${line}\n\nI came across`, { ...who, ...extra }).split("\n")[0];
  assert.equal(fix("Hi Bharath,"), "Hi Team Acme,");
  assert.equal(fix("Dear Bharath R.,"), "Dear Team Acme,");
  assert.equal(fix("Team Acme,"), "Hi Team Acme,");
  for (const ok of ["Hi Team Acme,", "Dear Sir/Madam,", "Dear Hiring Manager,", "Hello,", "I came across your post"]) assert.equal(fix(ok), ok);
  assert.equal(fix("Hi Bharath,", { to: "bharath@acme.com" }), "Hi Bharath,");
  assert.equal(fix("Hi Nikita,", { to: "nikita@acme.com" }), "Hi Nikita,", "someone the address really belongs to");
  assert.equal(fix("Hi Nikita,"), "Hi Team Acme,");
  assert.equal(fix("Hi Nikita,", { keepOtherNames: true }), "Hi Nikita,", "a name the user asked for");
  assert.equal(fix("Hi Bharath,", { keepOtherNames: true }), "Hi Team Acme,");
});

test("CC: only addresses the post asks to copy", () => {
  const cc = (text, to = "jobs@x.com") => ccFromPost(text, to);
  assert.deepEqual(cc("share your profile at jobs@x.com and keep in CC rajat.garg@x.com\nPlease share"), ["rajat.garg@x.com"]);
  assert.deepEqual(cc("Email: jobs@x.com\nCC: talent@x.com\nJob board: https://x.y"), ["talent@x.com"]);
  assert.deepEqual(cc("Mail jobs@x.com (cc: a@x.com, b@x.com)."), ["a@x.com", "b@x.com"]);
  assert.deepEqual(cc("Mail jobs@x.com with a@x.com & b@x.com in CC. Questions? help@x.com"), ["a@x.com", "b@x.com"]);
  assert.deepEqual(cc("Write to jobs@x.com, cc'ing a@x.com"), ["a@x.com"]);
  for (const none of ["Mail jobs@x.com or hr@x.com", "CC me. Mail hr@x.com", "Success at acc@x.com", "CC jobs@x.com", "", null]) assert.deepEqual(cc(none), [], none);
});

test("CC: tidied, checked and put in the email header", () => {
  assert.deepEqual(cleanCc("a@x.com; A@x.com, to@x.com  b@x.com", "TO@x.com"), ["a@x.com", "b@x.com"]);
  assert.deepEqual(cleanCc(undefined), []);
  const mail = { to: "to@x.com", subject: "s", body: "b" };
  assert.match(buildMimeMessage({ ...mail, cc: ["a@x.com", "b@x.com"] }), /^To: to@x\.com\r\nCc: a@x\.com, b@x\.com\r\nSubject/);
  assert.doesNotMatch(buildMimeMessage(mail), /^Cc:/m);
  for (const bad of [["nope"], ["a@x.com\r\nBcc: z@x.com"]]) assert.throws(() => buildMimeMessage({ ...mail, cc: bad }), /CC address/);
});
