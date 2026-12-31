# Vector experiment: infrastructure and mechanics validation

**The embeddings are fake (fake-hash-v1@1024). These numbers do not measure semantic search.** The vector column shows
spelling overlap between texts, passed through pgvector.

pgvector 0.8.7; 30 projects, 32 chunks, 25 queries.
Results belonging to another user: 0.

| Method | Queries | n | Recall@3 | Recall@5 | MRR |
|---|---|---|---|---|---|
| ILIKE on name (current app) | english | 10 | 0.10 | 0.10 | 0.10 |
| ILIKE on name (current app) | persian | 7 | 0.00 | 0.00 | 0.00 |
| ILIKE on name (current app) | cross | 5 | 0.00 | 0.00 | 0.00 |
| ILIKE on name (current app) | all | 22 | 0.05 | 0.05 | 0.05 |
| ILIKE per word, name + description | english | 10 | 0.70 | 0.70 | 0.63 |
| ILIKE per word, name + description | persian | 7 | 0.86 | 0.86 | 0.86 |
| ILIKE per word, name + description | cross | 5 | 0.00 | 0.00 | 0.00 |
| ILIKE per word, name + description | all | 22 | 0.59 | 0.59 | 0.56 |
| Vector, fake embeddings | english | 10 | 0.60 | 0.90 | 0.57 |
| Vector, fake embeddings | persian | 7 | 1.00 | 1.00 | 0.93 |
| Vector, fake embeddings | cross | 5 | 0.00 | 0.00 | 0.09 |
| Vector, fake embeddings | all | 22 | 0.59 | 0.73 | 0.57 |

## Queries with no relevant project (results returned)

| Query | Name | Keyword | Vector (top similarity) |
|---|---|---|---|
| cryptocurrency mining rig | 0 | 1 | 15 (0.07) |
| طراحی بازی موبایل | 0 | 0 | 15 (0.05) |
| wedding catering menu | 0 | 0 | 15 (0.10) |

## Rank of the first relevant project (- = not found)

| Group | Query | Expected | Name | Keyword | Vector |
|---|---|---|---|---|---|
| english | barcode scanning in the warehouse | Stockroom Scanner | - | 1 | 1 |
| english | where do employees ask for time off? | Leave Desk | - | 3 | 5 |
| english | recruiting candidates | Hiring Pipeline | - | - | 2 |
| english | automating accounts payable | Invoice Autopilot | - | - | 3 |
| english | optimising driver itineraries | Route Planner | - | 1 | 4 |
| english | repairing broken fridges at customer sites | Field Service App | - | 1 | 1 |
| english | keeping medicine cold during transport | Cold Chain Monitor | - | 1 | 4 |
| english | reducing utility consumption in our buildings | Energy Dashboard | - | 1 | 1 |
| english | tracking company hardware | Asset Register | - | - | 8 |
| english | Dealer CRM | Dealer CRM | 1 | 1 | 1 |
| persian | محاسبه حقوق و بیمه کارمندان | سامانه حقوق و دستمزد | - | 1 | 1 |
| persian | کنترل موجودی کالا | مدیریت انبار مرکزی | - | 1 | 1 |
| persian | مشتری بسته‌اش کجاست؟ | پیگیری مرسولات | - | 1 | 1 |
| persian | برنامه وفاداری و تخفیف | باشگاه مشتریان | - | 1 | 1 |
| persian | تهیه مواد از فروشندگان | سامانه خرید و تدارکات | - | - | 2 |
| persian | مدیریت کامیون‌ها و رانندگان | حمل‌ونقل ناوگان | - | 1 | 1 |
| persian | دفترداری و فاکتور | حسابداری فروشگاه | - | 1 | 1 |
| cross | سیستم مدیریت ارتباط با مشتری برای تیم فروش | Customer Hub | - | - | 10 |
| cross | employee salary calculation | سامانه حقوق و دستمزد | - | - | 9 |
| cross | درخواست مرخصی کارمندان | Leave Desk | - | - | 10 |
| cross | training new staff | آموزش کارکنان | - | - | 15 |
| cross | نوبت‌دهی بیماران | Clinic Scheduler | - | - | 14 |