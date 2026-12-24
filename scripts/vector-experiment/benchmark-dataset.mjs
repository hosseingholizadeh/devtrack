// Phase 2 additions: harder queries, and projects that resemble others without answering the same questions.
// dataset.mjs is unchanged, so its 25 queries stay comparable with Phase 1.
// Written on 2026-12-24, before any real embedding model was run. Do not tune labels to a result.
import { PROJECTS, QUERIES } from "./dataset.mjs";

const id = (user, n) => `${user === "alpha" ? "a" : "b"}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const project = (user, n, name, description) => ({ id: id(user, n), user, name, description });

export const EXTRA_PROJECTS = [
  project("alpha", 16, "Customer Feedback Wall", "Collects survey ratings and product reviews after a purchase and lets visitors vote on improvement ideas."),
  project("alpha", 17, "Fleet Insurance Register", "Keeps the insurance policies, accident claims and renewal dates of every company vehicle."),
  project("alpha", 18, "Room and Desk Booking", "Staff reserve meeting rooms and hot desks, and a floor map shows which ones are taken."),
  project("alpha", 19, "آرشیو قراردادها", "نگهداری قراردادهای مشتریان و تامین‌کنندگان، یادآوری تاریخ تمدید و امضای الکترونیک."),
  project("beta", 16, "Supplier Scorecard", "Rates each vendor every quarter on delivery punctuality and the share of defective goods."),
  project("beta", 17, "Warranty Claims", "Customers register an appliance and request a free repair while it is still under guarantee."),
  project("beta", 18, "رزرو خودرو سازمانی", "کارمندان برای ماموریت‌ها خودروی شرکت را رزرو می‌کنند و تحویل کلید و کیلومتر ثبت می‌شود."),
  project("beta", 19, "Campaign Studio", "Plans email and social media marketing campaigns and measures opens, clicks and leads per channel."),
];

const query = (user, group, text, expected, note) => ({ user, group, text, expected: expected.map((n) => id(user, n)), note });

export const EXTRA_QUERIES = [
  query("alpha", "cross", "پیش‌بینی هزینه سالانه واحدها و مقایسه با عملکرد واقعی", [12], "Persian to English"),
  query("alpha", "cross", "خواندن خودکار صورتحساب تامین‌کننده و آماده کردن پرداخت", [5], "Persian to English"),
  query("beta", "cross", "هشدار گرم شدن واکسن‌ها در مسیر", [3], "Persian to English"),
  query("beta", "cross", "پس گرفتن جنس از خریدار و برگرداندن پول", [11], "Persian to English, other terms"),
  query("beta", "cross", "مصرف برق و گاز ساختمان‌ها", [15], "Persian to English"),
  query("alpha", "cross", "tracking parcels until they reach the customer's door", [10], "English to Persian"),
  query("alpha", "cross", "points and birthday rewards for repeat buyers", [11], "English to Persian, other terms"),
  query("beta", "cross", "requesting quotes from vendors before buying", [7], "English to Persian"),
  query("beta", "cross", "profit and loss statement and cheques received", [12], "English to Persian"),
  query("beta", "cross", "how much fuel do our truck drivers burn", [8], "English to Persian"),
  query("alpha", "english", "PTO approval workflow", [6], "business jargon"),
  query("alpha", "english", "talent acquisition funnel", [7], "business jargon"),
  query("alpha", "english", "ticketing system for client complaints", [15], "similar: feedback wall"),
  query("alpha", "english", "renewing policies for our vans", [17], "similar: route planner"),
  query("alpha", "english", "reserve a conference room", [18], "similar: leave desk"),
  query("beta", "english", "which vendors deliver late or ship faulty goods", [16], "similar: procurement"),
  query("beta", "english", "free repair of a broken appliance", [17], "similar: returns, asset register"),
  query("beta", "english", "reverse logistics", [11], "business jargon"),
  query("alpha", "persian", "پرداخت مزد ماهیانه پرسنل", [8], "other terms"),
  query("alpha", "persian", "تمدید پیمان‌ها و امضای دیجیتال", [19], "other terms"),
  query("beta", "persian", "گرفتن ماشین اداره برای سفر کاری", [18], "similar: fleet transport"),
  query("beta", "persian", "دوره‌های یادگیری برای نیروهای تازه‌وارد", [6], "other terms"),
  query("alpha", "none", "recipe sharing and meal planning app", [], "no relevant project"),
  query("alpha", "none", "سامانه امانت کتاب کتابخانه", [], "no relevant project"),
  query("alpha", "none", "live streaming of football matches", [], "no relevant project"),
  query("beta", "none", "online voting for elections", [], "no relevant project"),
  query("beta", "none", "پیش‌بینی وضع هوا", [], "no relevant project"),
  query("beta", "none", "gym membership and workout tracking", [], "no relevant project"),
];

export const ALL_PROJECTS = [...PROJECTS, ...EXTRA_PROJECTS];
export const ALL_QUERIES = [...QUERIES, ...EXTRA_QUERIES];

/**
 * `core` is exactly Phase 1's corpus and queries; `full` is everything; `new` is the added queries only, over the
 * full corpus. The search is exact, so ranking the full corpus and leaving out the added projects gives the same
 * order as indexing without them.
 */
export const VIEWS = {
  core: { queries: QUERIES, projects: new Set(PROJECTS.map((p) => p.id)) },
  full: { queries: ALL_QUERIES, projects: new Set(ALL_PROJECTS.map((p) => p.id)) },
  new: { queries: EXTRA_QUERIES, projects: new Set(ALL_PROJECTS.map((p) => p.id)) },
};
