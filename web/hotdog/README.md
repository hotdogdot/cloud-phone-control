# hotdog. — เว็บ

[เปิดแดชบอร์ด Cloud Phone](https://cloud-phone-control.vercel.app/) เพื่อจับคู่หลายเครื่องและเลือกเครื่องที่จะดูจอ แตะ/ปัด จัดการโปรแกรมใน Termux หรือส่งไฟล์

ซอร์สหน้าเว็บอยู่ใน `Dashboard.tsx` และใช้ React/TypeScript. จากโฟลเดอร์โปรเจกต์ใช้ `npm ci`, `npm run typecheck` และ `npm run build` เพื่อสร้างเว็บใน `web/hotdog/dist/` จากนั้นเปิดผ่าน [Python relay](../../README.md#ต้นแบบแชร์จอจริง)

## อ้างอิงการออกแบบ

- [Unslop ของ Damir Sokolovsky](https://github.com/heydamir/unslop) — โทน Midnight Steel Blue แบบเรียบและลำดับสายตาที่เน้นภาพจากเครื่อง
- [UI Moments ของ Guanmo](https://github.com/guanmo-ai/ui-moments) — ฟีดแบ็กคัดลอกรหัสและสลับโหมดดู/ควบคุม
- [Magic UI](https://github.com/magicuidesign/magicui) — แนวทางการเผยผลคำสั่งด้วยแอนิเมชันสั้นที่รองรับการลดการเคลื่อนไหว
