// Invented projects for two invented users. No real user or production data. Ids are fixed, so runs are reproducible.
// The expected results of every query were written before any retrieval was run; do not tune them to a result.

export const USERS = {
  alpha: "a0000000-0000-4000-8000-000000000000",
  beta: "b0000000-0000-4000-8000-000000000000",
};

const id = (user, n) => `${user === "alpha" ? "a" : "b"}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const project = (user) => (n, name, description) => ({ id: id(user, n), user, name, description });
const a = project("alpha");
const b = project("beta");

export const PROJECTS = [
  a(1, "Northwind ERP Rollout", "Replace the spreadsheets of three factories with one enterprise resource planning platform. Covers purchasing, production orders, bills of materials and the general ledger."),
  a(2, "Customer Hub", "A CRM where the sales team records leads, follows opportunities through the pipeline and sees every call and email with an account."),
  a(3, "Stockroom Scanner", "Handheld barcode scanning for warehouse staff: receiving goods, moving pallets between shelves, cycle counts and alerts when an item runs low."),
  a(4, "Route Planner", "Plan daily delivery rounds for a fleet of vans. Orders stops to save fuel, respects time windows and shows drivers their route on a phone."),
  a(5, "Invoice Autopilot", "Read supplier bills from PDF attachments, match them to purchase orders and queue payments for approval."),
  a(6, "Leave Desk", "Employees request vacation and sick days, managers approve them, and the team calendar shows who is away."),
  a(7, "Hiring Pipeline", "Track job applicants from application to offer: interview scheduling, scorecards and rejection letters."),
  a(8, "سامانه حقوق و دستمزد", "محاسبه ماهانه حقوق کارکنان، اضافه‌کاری، مالیات و بیمه، و صدور فیش حقوقی برای هر کارمند."),
  a(9, "مدیریت انبار مرکزی", "ثبت ورود و خروج کالا، موجودی لحظه‌ای قفسه‌ها، هشدار کمبود و شمارش دوره‌ای انبار."),
  a(10, "پیگیری مرسولات", "رهگیری بسته‌ها از انبار تا در خانه مشتری، اطلاع‌رسانی پیامکی وضعیت ارسال و ثبت امضای تحویل‌گیرنده."),
  a(11, "باشگاه مشتریان", "امتیاز وفاداری برای هر خرید، کد تخفیف، پیشنهاد ویژه تولد و گزارش مشتریان غیرفعال."),
  a(12, "Budget Board", "Department heads plan next year's spending, compare actual costs with the plan each month and explain overruns."),
  a(
    13,
    "Field Service App",
    [
      "Technicians who repair commercial refrigeration equipment use this application on site. It replaces the paper work orders that were collected at the end of each week and typed in by the office.",
      "A dispatcher assigns visits according to each technician's certification and location. The technician sees the customer address, the equipment history and the previous faults before arriving.",
      "During the visit they record the diagnosis, the parts they used and the time spent, take photographs, and collect a signature from the customer. The application works without a network connection and synchronises later.",
      "Parts used are deducted from the van stock, and a draft invoice is created for the accounting team to review. Recurring maintenance contracts generate visits automatically every quarter.",
      "Later releases should add remote temperature monitoring so that a failing compressor raises a ticket before the customer notices that food is spoiling.",
    ].join("\n\n"),
  ),
  a(14, "Website Refresh", "New marketing pages, faster images and a blog."),
  a(15, "Helpdesk Portal", "Customers open support tickets, agents answer them, and overdue requests are escalated to a supervisor."),

  b(1, "Clinic Scheduler", "Patients book appointments online, doctors see their day, and reminders reduce missed visits."),
  b(2, "Dealer CRM", "Car dealership sales tracking: showroom visitors, test drives, quotes and follow-up calls."),
  b(3, "Cold Chain Monitor", "Temperature sensors in refrigerated trucks report every minute and raise an alarm when vaccines get too warm."),
  b(4, "Ledger Migration", "Move ten years of accounting entries from the old finance package into the new one and reconcile the balances."),
  b(5, "Payroll Export", "Send approved hours and bonuses to the external salary provider at the end of each month."),
  b(6, "آموزش کارکنان", "دوره‌های آنلاین برای کارمندان جدید، آزمون پایان دوره و صدور گواهینامه."),
  b(7, "سامانه خرید و تدارکات", "ثبت درخواست خرید، استعلام قیمت از تامین‌کنندگان، تایید مدیر و پیگیری سفارش تا دریافت کالا."),
  b(8, "حمل‌ونقل ناوگان", "برنامه‌ریزی مسیر کامیون‌ها، ثبت مصرف سوخت، سرویس دوره‌ای خودروها و عملکرد رانندگان."),
  b(9, "Asset Register", "List every laptop and monitor, who holds it, its warranty date and when to replace it."),
  b(10, "Demand Forecast", "Predict next quarter's sales per product from past orders and seasonality so that buyers order the right quantities."),
  b(11, "Returns Desk", "Handle goods that shoppers send back: approve the request, inspect the item, restock or scrap it and refund the money."),
  b(12, "حسابداری فروشگاه", "صدور فاکتور فروش، ثبت هزینه‌ها، گزارش سود و زیان و پیگیری چک‌های دریافتی."),
  b(13, "Quality Audits", "Inspectors fill checklists on the production line, log defects with photos and assign corrective actions."),
  b(14, "Visitor Badges", "Reception registers guests and prints passes."),
  b(
    15,
    "Energy Dashboard",
    [
      "Facility managers want to understand where electricity, gas and water are being consumed across the company's twelve buildings, and why the bills differ so much between sites of a similar size.",
      "Smart meters send readings every fifteen minutes. The dashboard groups them by building, floor and tenant, compares each period with the same period last year and corrects for outdoor temperature.",
      "Unusual consumption, such as heating that runs through a weekend or a tap that never stops overnight, is flagged by email to the responsible manager together with a chart of the affected meter.",
      "Monthly reports feed the sustainability statement, converting consumption into estimated carbon emissions with the factors published by the utility companies.",
      "A second phase will let tenants see their own share and will suggest savings, ordered by how quickly each investment pays for itself.",
    ].join("\n\n"),
  ),
];

const query = (user, group, text, expected, note) => ({ user, group, text, expected: expected.map((n) => id(user, n)), note });

export const QUERIES = [
  query("alpha", "english", "barcode scanning in the warehouse", [3], "shared words"),
  query("alpha", "english", "where do employees ask for time off?", [6], "synonyms"),
  query("alpha", "english", "recruiting candidates", [7], "synonyms"),
  query("alpha", "english", "automating accounts payable", [5], "synonyms"),
  query("alpha", "english", "optimising driver itineraries", [4], "synonyms"),
  query("alpha", "english", "repairing broken fridges at customer sites", [13], "synonyms, long project"),
  query("beta", "english", "keeping medicine cold during transport", [3], "synonyms"),
  query("beta", "english", "reducing utility consumption in our buildings", [15], "long project"),
  query("beta", "english", "tracking company hardware", [9], "synonyms"),
  query("beta", "english", "Dealer CRM", [2], "exact name"),
  query("alpha", "persian", "محاسبه حقوق و بیمه کارمندان", [8], "shared words"),
  query("alpha", "persian", "کنترل موجودی کالا", [9], "shared words"),
  query("alpha", "persian", "مشتری بسته‌اش کجاست؟", [10], "synonyms"),
  query("alpha", "persian", "برنامه وفاداری و تخفیف", [11], "shared words"),
  query("beta", "persian", "تهیه مواد از فروشندگان", [7], "synonyms"),
  query("beta", "persian", "مدیریت کامیون‌ها و رانندگان", [8], "shared words"),
  query("beta", "persian", "دفترداری و فاکتور", [12], "synonyms"),
  query("alpha", "cross", "سیستم مدیریت ارتباط با مشتری برای تیم فروش", [2], "Persian query, English project"),
  query("alpha", "cross", "employee salary calculation", [8], "English query, Persian project"),
  query("alpha", "cross", "درخواست مرخصی کارمندان", [6], "Persian query, English project"),
  query("beta", "cross", "training new staff", [6], "English query, Persian project"),
  query("beta", "cross", "نوبت‌دهی بیماران", [1], "Persian query, English project"),
  query("alpha", "none", "cryptocurrency mining rig", [], "no relevant project"),
  query("beta", "none", "طراحی بازی موبایل", [], "no relevant project"),
  query("beta", "none", "wedding catering menu", [], "no relevant project"),
];
