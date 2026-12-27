// The fixed, made-up corpus and relevance labels of the retrieval quality benchmark. No real project, person or company.
//
// Ground truth: a project is relevant to a query when its own text describes what the query asks for. A project that
// only shares a word with the query ("bank", "python") is not. Labels were set by hand, before running any search.
// Changing a project, a query or a label changes the results: update `quality-expected.json` with it.
//
// Each topic exists in one language only, so that a cross-language query has one right answer.

export type BenchmarkProject = { key: string; language: "en" | "fa"; name: string; description: string };

export const QUERY_TYPES = [
  "exact_name",
  "partial_name",
  "technical",
  "business",
  "conceptual",
  "disambiguation",
  "synonym",
  "spelling",
  "ambiguous",
  "irrelevant",
] as const;
export type QueryType = (typeof QUERY_TYPES)[number];

/** The language of the query, then that of the projects it should find. */
export type LanguagePair = "en-en" | "fa-fa" | "fa-en" | "en-fa";

export type BenchmarkQuery = {
  id: string;
  pair: LanguagePair;
  type: QueryType;
  text: string;
  /** Keys of the relevant projects. Empty only for `irrelevant`. */
  relevant: string[];
};

const en = (key: string, name: string, description: string): BenchmarkProject => ({
  key,
  language: "en",
  name,
  description,
});
const fa = (key: string, name: string, description: string): BenchmarkProject => ({
  key,
  language: "fa",
  name,
  description,
});

export const PROJECTS: BenchmarkProject[] = [
  en("stockroom", "Stockroom Atlas", "Tracks inventory across three warehouses. Staff scan barcodes on arrival and dispatch, and the system warns when a shelf runs low."),
  en("payroll", "Payroll Harbor", "Calculates monthly salaries, overtime and tax deductions, and produces payslips for employees."),
  en("invoices", "Ledger Lantern", "Issues invoices to customers, records payments and chases overdue accounts receivable."),
  en("bankrec", "Bank Reconciliation Tool", "Matches bank statement lines against the accounting ledger and flags unexplained transactions."),
  en("riverbank", "River Bank Watch", "Monitors erosion of a river bank with photographs and water level sensors."),
  en("scheduler", "Python Job Scheduler", "A service written in Python that runs background tasks on a cron schedule, with retries and a queue."),
  en("terrarium", "Python Terrarium Monitor", "Keeps a pet snake enclosure at the right temperature and humidity and sends an alert when a heat lamp fails."),
  en("auth", "Gatekeeper", "Single sign-on service: OAuth 2.0, session tokens, password reset and multi factor authentication."),
  en("search", "Lantern Search", "Full text search over support articles with PostgreSQL, typo tolerance and ranking."),
  en("helpdesk", "Helpdesk Harbor", "Customer support ticketing: agents answer questions, escalate complaints and measure response times."),
  en("crm", "Pipeline Compass", "Sales pipeline for tracking leads, deals, follow-up calls and quarterly revenue forecasts."),
  en("clinic", "Clinic Appointments", "Patients book, move and cancel doctor visits online and receive a reminder the day before."),
  en("fleet", "Route Planner", "Plans delivery routes for a fleet of vans, shortening fuel use and arrival times."),
  en("greenhouse", "Greenhouse Keeper", "Automates irrigation in a greenhouse from soil moisture readings."),
  en("deploy", "Release Train", "Continuous integration and deployment pipelines: builds containers, runs tests and rolls back failed releases."),
  en("observability", "Signal Board", "Dashboard of server metrics, logs and alerts for on-call engineers."),
  en("recipes", "Pantry Cookbook", "Stores family recipes, scales ingredient amounts and builds a weekly shopping list."),
  en("erp", "Meridian ERP", "Enterprise resource planning for a small manufacturer: purchasing, production orders and materials."),
  en("newsletter", "Postmark Weekly", "Writes and sends a weekly email newsletter to subscribers and tracks open rates."),
  en("elearning", "Course Canvas", "Online lessons with video, quizzes, grades and certificates for students."),

  fa("library", "کتابخانه‌ی محله", "فهرست کتاب‌ها، ثبت امانت و بازگشت و یادآوری دیرکرد به اعضای کتابخانه."),
  fa("restaurant", "سفارش‌گیر رستوران", "ثبت سفارش غذا سر میز، ارسال به آشپزخانه و محاسبه‌ی صورت‌حساب مشتری."),
  fa("rent", "مدیریت اجاره", "پیگیری قرارداد اجاره‌ی ملک، دریافت ماهانه و یادآوری تمدید قرارداد به مستأجر."),
  fa("school", "کارنامه‌ساز", "ثبت نمره‌ی دانش‌آموزان، حضور و غیاب و تهیه‌ی کارنامه برای مدرسه."),
  fa("dairy", "دامداری سپید", "ثبت تولید روزانه‌ی شیر گاوها، تغذیه‌ی دام و سلامت گله."),
  fa("faucet", "انبار شیرآلات", "موجودی شیرآلات و لوله و اتصالات فروشگاه لوازم ساختمانی و هشدار کمبود کالا."),
  fa("gym", "باشگاه ورزشی", "عضویت ورزشکاران، برنامه‌ی تمرین و تمدید شهریه."),
  fa("travel", "برنامه‌ریز سفر", "چیدن برنامه‌ی سفر، رزرو هتل و بلیت و تقسیم هزینه بین همسفران."),
  fa("charity", "صندوق خیریه", "ثبت کمک‌های مردمی، خانواده‌های تحت پوشش و گزارش مالی خیریه."),
  fa("garage", "تعمیرگاه خودرو", "پذیرش خودرو، سابقه‌ی تعمیرات، قطعات مصرفی و اطلاع‌رسانی آماده شدن ماشین به مشتری."),
  fa("election", "رأی‌گیری مجمع", "برگزاری رأی‌گیری اینترنتی برای اعضای تعاونی و شمارش آرا."),
  fa("museum", "گنجینه‌ی موزه", "ثبت آثار تاریخی موزه، محل نگهداری و وضعیت مرمت هر شیء."),
  fa("parking", "پارکینگ هوشمند", "تشخیص پلاک خودرو، محاسبه‌ی هزینه‌ی توقف و نمایش جای خالی."),
  fa("translate", "دستیار ترجمه", "ابزار ترجمه‌ی متن با واژه‌نامه‌ی تخصصی و نگهداری ترجمه‌های قبلی."),
  fa("water", "کنتور آب", "قرائت کنتور آب مشترکان، صدور قبض و گزارش مصرف غیرعادی."),
];

const q = (id: string, pair: LanguagePair, type: QueryType, text: string, ...relevant: string[]): BenchmarkQuery => ({
  id,
  pair,
  type,
  text,
  relevant,
});

export const QUERIES: BenchmarkQuery[] = [
  // English about English projects.
  q("e01", "en-en", "exact_name", "Stockroom Atlas", "stockroom"),
  q("e02", "en-en", "exact_name", "Release Train", "deploy"),
  q("e03", "en-en", "partial_name", "Meridian", "erp"),
  q("e04", "en-en", "partial_name", "reconciliation", "bankrec"),
  q("e05", "en-en", "technical", "OAuth session tokens", "auth"),
  q("e06", "en-en", "technical", "cron background queue with retries", "scheduler"),
  q("e07", "en-en", "technical", "container builds and rollback", "deploy"),
  q("e08", "en-en", "business", "overdue customer invoices", "invoices"),
  q("e09", "en-en", "business", "sales leads and revenue forecast", "crm"),
  q("e10", "en-en", "business", "enterprise resource planning", "erp"),
  q("e11", "en-en", "conceptual", "knowing what to restock before we run out", "stockroom", "erp"),
  q("e12", "en-en", "conceptual", "paying our staff at the end of the month", "payroll"),
  q("e13", "en-en", "conceptual", "engineers being woken when a machine misbehaves", "observability"),
  q("e14", "en-en", "disambiguation", "bank transactions that do not add up", "bankrec"),
  q("e15", "en-en", "disambiguation", "python reptile habitat", "terrarium"),
  q("e16", "en-en", "disambiguation", "python automation of recurring tasks", "scheduler"),
  q("e17", "en-en", "synonym", "physician consultation booking", "clinic"),
  q("e18", "en-en", "synonym", "stock levels in storage depots", "stockroom"),
  q("e19", "en-en", "synonym", "client complaints and enquiries", "helpdesk"),
  q("e20", "en-en", "spelling", "athentication and pasword reset", "auth"),
  q("e21", "en-en", "spelling", "newsleter subscribers", "newsletter"),
  q("e22", "en-en", "ambiguous", "monitoring", "observability", "riverbank", "terrarium"),
  q("e23", "en-en", "ambiguous", "harbor", "payroll", "helpdesk"),

  // Persian about Persian projects.
  q("f01", "fa-fa", "exact_name", "پارکینگ هوشمند", "parking"),
  q("f02", "fa-fa", "partial_name", "تعمیرگاه", "garage"),
  q("f03", "fa-fa", "technical", "تشخیص پلاک", "parking"),
  q("f04", "fa-fa", "business", "صدور قبض مشترکان", "water"),
  q("f05", "fa-fa", "business", "گزارش مالی کمک‌های مردمی", "charity"),
  q("f06", "fa-fa", "conceptual", "کسی کتابی را دیر برگردانده", "library"),
  q("f07", "fa-fa", "conceptual", "مشتری چه غذایی خواسته و چقدر باید بپردازد", "restaurant"),
  q("f08", "fa-fa", "disambiguation", "تولید شیر گاو", "dairy"),
  q("f09", "fa-fa", "disambiguation", "فروش شیر و لوله", "faucet"),
  q("f10", "fa-fa", "synonym", "تعمیر اتومبیل", "garage"),
  q("f11", "fa-fa", "synonym", "کرایه‌ی خانه", "rent"),
  // Arabic yeh and kaf, as some keyboards type them, and no half-space.
  q("f12", "fa-fa", "spelling", "مديريت كتابخانه", "library"),
  q("f13", "fa-fa", "spelling", "دانشآموزان مدرسه", "school"),
  q("f14", "fa-fa", "ambiguous", "عضویت اعضا", "gym", "library", "election"),

  // Persian about English projects.
  q("x01", "fa-en", "business", "محاسبه حقوق و دستمزد کارمندان", "payroll"),
  q("x02", "fa-en", "conceptual", "مدیریت موجودی انبار با بارکد", "stockroom"),
  q("x03", "fa-en", "conceptual", "نوبت گرفتن بیماران از پزشک", "clinic"),
  q("x04", "fa-en", "technical", "استقرار خودکار و اجرای تست‌ها", "deploy"),
  q("x05", "fa-en", "conceptual", "دستور پخت و فهرست خرید", "recipes"),
  q("x06", "fa-en", "technical", "پروژه‌ی python برای زمان‌بندی کارها", "scheduler"),

  // English about Persian projects.
  q("y01", "en-fa", "business", "lending books to library members", "library"),
  q("y02", "en-fa", "conceptual", "reading water meters and billing", "water"),
  q("y03", "en-fa", "conceptual", "car repair workshop", "garage"),
  q("y04", "en-fa", "business", "collecting monthly rent from tenants", "rent"),
  q("y05", "en-fa", "technical", "license plate recognition", "parking"),
  q("y06", "en-fa", "conceptual", "milk production of cows", "dairy"),

  // Nothing in the corpus is about these.
  q("n01", "en-en", "irrelevant", "satellite orbit mechanics"),
  q("n02", "en-en", "irrelevant", "wedding photography portfolio"),
  q("n03", "fa-fa", "irrelevant", "پیش‌بینی زلزله"),
  q("n04", "en-en", "irrelevant", "cryptocurrency arbitrage bot"),
];
