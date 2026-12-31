# Embedding benchmark

38 projects, 40 chunks, 53 queries. Results belonging to another user: 0.
Entries are Recall@3 / Recall@5 / MRR. `fake-hash` is not a semantic model.

## Phase 1 corpus and queries (comparable with phase1-report.md)

| Method | english (10) | persian (7) | cross (5) | fa-to-en (3) | en-to-fa (2) | all (22) |
|---|---|---|---|---|---|---|
| ILIKE keywords | 0.70 / 0.70 / 0.63 | 0.86 / 0.86 / 0.86 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.59 / 0.59 / 0.56 |
| ILIKE name only | 0.10 / 0.10 / 0.10 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.05 / 0.05 / 0.05 |
| fake-hash-v1@1024 | 0.60 / 0.90 / 0.57 | 1.00 / 1.00 / 0.93 | 0.00 / 0.00 / 0.09 | 0.00 / 0.00 / 0.09 | 0.00 / 0.00 / 0.09 | 0.59 / 0.73 / 0.57 |
| voyage-4-lite@1024 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 |
| voyage-4@1024 | 1.00 / 1.00 / 0.95 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 0.98 |

## All projects and queries

| Method | english (18) | persian (11) | cross (15) | fa-to-en (8) | en-to-fa (7) | all (44) |
|---|---|---|---|---|---|---|
| ILIKE keywords | 0.61 / 0.61 / 0.55 | 0.82 / 0.82 / 0.82 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.45 / 0.45 / 0.43 |
| ILIKE name only | 0.06 / 0.06 / 0.06 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.02 / 0.02 / 0.02 |
| fake-hash-v1@1024 | 0.61 / 0.89 / 0.58 | 1.00 / 1.00 / 0.91 | 0.00 / 0.00 / 0.09 | 0.00 / 0.00 / 0.10 | 0.00 / 0.00 / 0.07 | 0.50 / 0.61 / 0.50 |
| voyage-4-lite@1024 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 |
| voyage-4@1024 | 1.00 / 1.00 / 0.96 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 0.98 |

## Added queries only

| Method | english (8) | persian (4) | cross (10) | fa-to-en (5) | en-to-fa (5) | all (22) |
|---|---|---|---|---|---|---|
| ILIKE keywords | 0.50 / 0.50 / 0.44 | 0.75 / 0.75 / 0.75 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.32 / 0.32 / 0.30 |
| ILIKE name only | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.00 |
| fake-hash-v1@1024 | 0.63 / 0.88 / 0.63 | 1.00 / 1.00 / 0.88 | 0.00 / 0.00 / 0.09 | 0.00 / 0.00 / 0.12 | 0.00 / 0.00 / 0.07 | 0.41 / 0.50 / 0.43 |
| voyage-4-lite@1024 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 |
| voyage-4@1024 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 |

## Unanswerable queries (9) and similarity threshold

| Method | Returned results | Top similarity, unanswerable (min/median/max) | First relevant (min/median/max) |
|---|---|---|---|
| ILIKE keywords | 6 of 9 | - | - |
| ILIKE name only | 0 of 9 | - | - |
| fake-hash-v1@1024 | 9 of 9 | 0.03 / 0.10 / 0.26 | -0.06 / 0.09 / 0.59 |
| voyage-4-lite@1024 | 9 of 9 | 0.22 / 0.29 / 0.42 | 0.32 / 0.51 / 0.69 |
| voyage-4@1024 | 9 of 9 | 0.22 / 0.26 / 0.43 | 0.32 / 0.52 / 0.64 |

Threshold chosen on the original queries, then applied unchanged to the added ones:

| Method | Threshold | Original: recall@5, rejected | Added: recall@5, rejected |
|---|---|---|---|
| fake-hash-v1@1024 | 0.115 | 0.50, 3 of 3 | 0.36, 2 of 6 |
| voyage-4-lite@1024 | 0.315 | 1.00, 3 of 3 | 1.00, 3 of 6 |
| voyage-4@1024 | 0.295 | 1.00, 3 of 3 | 1.00, 2 of 6 |

## Cost and latency

| Model | Index tokens | Query tokens | List price USD | Indexing ms | Document API ms | Query API ms (median/p95/max) | Retries |
|---|---|---|---|---|---|---|---|
| voyage-4-lite@1024 | 1576 | 457 | 0.000041 | 35228 | 2210 | 384 / 838 / 874 | 0 |
| voyage-4@1024 | 1576 | 457 | 0.000122 | 35371 | 1361 | 385 / 841 / 920 | 0 |

Indexing time includes database writes and any waiting for the rate limit; API times do not include waiting.

## Rank of the first relevant project (- = not found)

| Group | Query | ILIKE keywords | ILIKE name only | fake-hash-v1@1024 | voyage-4-lite@1024 | voyage-4@1024 |
|---|---|---|---|---|---|---|
| english | barcode scanning in the warehouse | 1 | - | 1 | 1 | 1 |
| english | where do employees ask for time off? | 3 | - | 5 | 1 | 1 |
| english | recruiting candidates | - | - | 3 | 1 | 1 |
| english | automating accounts payable | - | - | 3 | 1 | 1 |
| english | optimising driver itineraries | 1 | - | 4 | 1 | 1 |
| english | repairing broken fridges at customer sites | 1 | - | 1 | 1 | 1 |
| english | keeping medicine cold during transport | 1 | - | 5 | 1 | 1 |
| english | reducing utility consumption in our buildings | 1 | - | 1 | 1 | 1 |
| english | tracking company hardware | - | - | 11 | 1 | 3 |
| english | Dealer CRM | 1 | 1 | 1 | 1 | 1 |
| persian | محاسبه حقوق و بیمه کارمندان | 1 | - | 1 | 1 | 1 |
| persian | کنترل موجودی کالا | 1 | - | 1 | 1 | 1 |
| persian | مشتری بسته‌اش کجاست؟ | 1 | - | 1 | 1 | 1 |
| persian | برنامه وفاداری و تخفیف | 1 | - | 1 | 1 | 1 |
| persian | تهیه مواد از فروشندگان | - | - | 2 | 1 | 1 |
| persian | مدیریت کامیون‌ها و رانندگان | 1 | - | 1 | 1 | 1 |
| persian | دفترداری و فاکتور | 1 | - | 1 | 1 | 1 |
| cross | سیستم مدیریت ارتباط با مشتری برای تیم فروش | - | - | 13 | 1 | 1 |
| cross | employee salary calculation | - | - | 10 | 1 | 1 |
| cross | درخواست مرخصی کارمندان | - | - | 12 | 1 | 1 |
| cross | training new staff | - | - | 18 | 1 | 1 |
| cross | نوبت‌دهی بیماران | - | - | 17 | 1 | 1 |
| cross | پیش‌بینی هزینه سالانه واحدها و مقایسه با عملکرد واقعی | - | - | 10 | 1 | 1 |
| cross | خواندن خودکار صورتحساب تامین‌کننده و آماده کردن پرداخت | - | - | 6 | 1 | 1 |
| cross | هشدار گرم شدن واکسن‌ها در مسیر | - | - | 9 | 1 | 1 |
| cross | پس گرفتن جنس از خریدار و برگرداندن پول | - | - | 11 | 1 | 1 |
| cross | مصرف برق و گاز ساختمان‌ها | - | - | 8 | 1 | 1 |
| cross | tracking parcels until they reach the customer's door | - | - | 11 | 1 | 1 |
| cross | points and birthday rewards for repeat buyers | - | - | 19 | 1 | 1 |
| cross | requesting quotes from vendors before buying | - | - | 15 | 1 | 1 |
| cross | profit and loss statement and cheques received | - | - | 15 | 1 | 1 |
| cross | how much fuel do our truck drivers burn | - | - | 16 | 1 | 1 |
| english | PTO approval workflow | - | - | 6 | 1 | 1 |
| english | talent acquisition funnel | - | - | 2 | 1 | 1 |
| english | ticketing system for client complaints | - | - | 5 | 1 | 1 |
| english | renewing policies for our vans | 2 | - | 1 | 1 | 1 |
| english | reserve a conference room | 1 | - | 1 | 1 | 1 |
| english | which vendors deliver late or ship faulty goods | 1 | - | 1 | 1 | 1 |
| english | free repair of a broken appliance | 1 | - | 1 | 1 | 1 |
| english | reverse logistics | - | - | 5 | 1 | 1 |
| persian | پرداخت مزد ماهیانه پرسنل | 1 | - | 1 | 1 | 1 |
| persian | تمدید پیمان‌ها و امضای دیجیتال | 1 | - | 1 | 1 | 1 |
| persian | گرفتن ماشین اداره برای سفر کاری | - | - | 2 | 1 | 1 |
| persian | دوره‌های یادگیری برای نیروهای تازه‌وارد | 1 | - | 1 | 1 | 1 |