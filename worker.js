// Durable Object class is retained because the production namespace was created
// with the v1 SQLite migration. The website does not currently depend on live events.
export class Usta24LiveHub {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return new Response(JSON.stringify({ success: true, service: "USTA24 Live Hub" }), {
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }
    return new Response("USTA24 Live Hub is ready", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;

    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
    });
    const body = async () => { try { return await request.json(); } catch { return null; } };
    const adminOK = () => {
      const h = request.headers.get("Authorization") || "";
      return Boolean(env.ADMIN_PASSWORD && h.startsWith("Bearer ") && h.slice(7) === env.ADMIN_PASSWORD);
    };
    const str = (v, max = 1000) => String(v ?? "").trim().slice(0, max);
    const phone = v => {
      let d = String(v || "").replace(/\D/g, "");
      if (d.startsWith("00")) d = d.slice(2);
      if (d.length === 9) d = "998" + d;
      return d;
    };
    const num = (v, fallback = 0) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n) : fallback;
    };
    const sendTG = async (token, chatId, text, extra = {}) => {
      if (!token || !chatId) return false;
      try {
        const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text, ...extra })
        });
        const j = await r.json();
        return Boolean(r.ok && j.ok);
      } catch (e) { console.error("Telegram send error", e); return false; }
    };
    const adminTG = (chatId, text, extra) => sendTG(env.TELEGRAM_BOT_TOKEN, chatId, text, extra);
    const customerTG = (chatId, text, extra) => sendTG(env.CUSTOMER_BOT_TOKEN, chatId, text, extra);
    const workerBotToken = env.WORKER_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN;
    const workerTG = (chatId, text, extra) => sendTG(workerBotToken, chatId, text, extra);
    const notifyCustomer = async (rawPhone, text) => {
      const p = phone(rawPhone);
      if (!p || !env.DB) return false;
      try {
        const c = await env.DB.prepare("SELECT chat_id FROM customer_telegram WHERE phone = ? LIMIT 1").bind(p).first();
        return c?.chat_id ? customerTG(c.chat_id, text) : false;
      } catch (e) { console.error("Customer lookup error", e); return false; }
    };
    const notifyAdmin = (text) => adminTG(env.USTA24_CHAT_ID || env.TELEGRAM_CHAT_ID, text);
    // Ustalarga umumiy tarqatma yo'q: faqat admin va aniq biriktirilgan ustaga xabar yuboriladi.
    const getOrder = id => env.DB.prepare("SELECT * FROM orders WHERE id = ? LIMIT 1").bind(id).first();

    // 10% commission reconciliation: create missing records for every completed,
    // priced order; refresh only unpaid records so paid accounting is immutable.
    const syncCompletedCommissions = async () => {
      await env.DB.prepare(`INSERT OR IGNORE INTO order_finances
        (order_id, order_price, commission_rate, commission_amount, payment_status, payment_method)
        SELECT id, price, 10, CAST(ROUND(price * 0.10) AS INTEGER), 'Kutilmoqda', 'Naqd'
        FROM orders
        WHERE status = 'Tugallandi' AND COALESCE(price, 0) > 0`).run();
      await env.DB.prepare(`UPDATE order_finances
        SET order_price = (SELECT price FROM orders WHERE orders.id = order_finances.order_id),
            commission_rate = 10,
            commission_amount = CAST(ROUND((SELECT price FROM orders WHERE orders.id = order_finances.order_id) * 0.10) AS INTEGER)
        WHERE payment_status <> 'To''landi'
          AND EXISTS (SELECT 1 FROM orders WHERE orders.id = order_finances.order_id
                      AND orders.status = 'Tugallandi' AND COALESCE(orders.price, 0) > 0)`).run();
    };

    // A completed order must have a price. UNIQUE(order_id) prevents duplicate commission rows.
    const completeOrder = async (id, expectedWorkerId = null) => {
      const order = await getOrder(id);
      if (!order) return { ok: false, error: "Buyurtma topilmadi" };
      if (expectedWorkerId !== null && (Number(order.worker_id || 0) !== Number(expectedWorkerId) || order.status !== "Bajarilmoqda")) {
        return { ok: false, error: "Buyurtma sizga biriktirilmagan yoki holati o'zgargan." };
      }
      const price = num(order.price, 0);
      if (price <= 0) return { ok: false, error: "Buyurtma narxi kiritilmagan. Avval narx kiriting." };
      const commission = Math.round(price * 0.10);
      if (expectedWorkerId !== null) {
        const changed = await env.DB.prepare("UPDATE orders SET status='Tugallandi' WHERE id=? AND worker_id=? AND status='Bajarilmoqda'").bind(id, Number(expectedWorkerId)).run();
        if (Number(changed.meta?.changes || 0) !== 1) return { ok: false, error: "Buyurtma boshqa joyda o'zgargan. Admin bilan bog'laning." };
        await env.DB.batch([
          env.DB.prepare(`INSERT OR IGNORE INTO order_finances
            (order_id, order_price, commission_rate, commission_amount, payment_status, payment_method)
            VALUES (?, ?, 10, ?, 'Kutilmoqda', 'Naqd')`).bind(id, price, commission),
          env.DB.prepare(`UPDATE order_finances SET order_price=?, commission_rate=10, commission_amount=?
            WHERE order_id=? AND payment_status <> 'To''landi'`).bind(price, commission, id)
        ]);
      } else {
        await env.DB.batch([
          env.DB.prepare(`INSERT OR IGNORE INTO order_finances
            (order_id, order_price, commission_rate, commission_amount, payment_status, payment_method)
            VALUES (?, ?, 10, ?, 'Kutilmoqda', 'Naqd')`).bind(id, price, commission),
          env.DB.prepare("UPDATE orders SET status = 'Tugallandi' WHERE id = ?").bind(id),
          env.DB.prepare(`UPDATE order_finances SET order_price=?, commission_rate=10, commission_amount=?
            WHERE order_id=? AND payment_status <> 'To''landi'`).bind(price, commission, id)
        ]);
      }
      return { ok: true, order: await getOrder(id), commission };
    };

    const ensureCustomer = async (name, rawPhone, address = "") => {
      const p = phone(rawPhone);
      if (!p) return;
      await env.DB.prepare(`INSERT INTO customers (name, phone, address)
        VALUES (?, ?, ?)
        ON CONFLICT(phone) DO UPDATE SET
          name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE customers.name END,
          address = CASE WHEN excluded.address <> '' THEN excluded.address ELSE customers.address END`)
        .bind(str(name, 150), p, str(address, 300)).run();
    };

    try {
      if (!env.DB && path.startsWith("/api/")) return json({ success: false, error: "D1 DB sozlanmagan" }, 500);

      // CUSTOMER TELEGRAM WEBHOOK — guided order flow + customer history
      if (path === "/api/customer-telegram-webhook" && method === "POST") {
        const received = str(request.headers.get("X-Telegram-Bot-Api-Secret-Token"));
        const expected = str(env.CUSTOMER_BOT_WEBHOOK_SECRET);
        if (!expected || received !== expected) return json({ success:false,error:"Webhook ruxsati yo'q" },403);
        const update = await body(), msg=update?.message, cb=update?.callback_query;
        const chatId=String(msg?.chat?.id||cb?.message?.chat?.id||"");
        if(!chatId||(msg?.chat?.type&&msg.chat.type!=="private")) return json({success:true});
        const send=(text,extra={})=>customerTG(chatId,text,extra);
        const menu={keyboard:[[{text:"🛠 Buyurtma berish"}],[{text:"📦 Buyurtmalarim"},{text:"📞 Operator"}],[{text:"🌐 USTA24 sayti"}]],resize_keyboard:true,is_persistent:true};
        const saveSession=async(step,data)=>env.DB.prepare("INSERT INTO customer_bot_sessions(chat_id,step,data,updated_at) VALUES(?,?,?,datetime('now')) ON CONFLICT(chat_id) DO UPDATE SET step=excluded.step,data=excluded.data,updated_at=datetime('now')").bind(chatId,step,JSON.stringify(data||{})).run();
        const getSession=async()=>{const r=await env.DB.prepare("SELECT step,data FROM customer_bot_sessions WHERE chat_id=?").bind(chatId).first();if(!r)return null;try{return{step:r.step,data:JSON.parse(r.data||"{}")}}catch{return{step:r.step,data:{}}}};
        const clearSession=async()=>env.DB.prepare("DELETE FROM customer_bot_sessions WHERE chat_id=?").bind(chatId).run();
        const answer=async(text)=>{if(!cb?.id||!env.CUSTOMER_BOT_TOKEN)return;try{await fetch("https://api.telegram.org/bot"+env.CUSTOMER_BOT_TOKEN+"/answerCallbackQuery",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({callback_query_id:cb.id,text,show_alert:false})})}catch(e){console.error("Customer callback answer error",e)}};
        const showServices=async()=>{const r=await env.DB.prepare("SELECT id,name FROM services WHERE status='Faol' ORDER BY name COLLATE NOCASE").all(),list=r.results||[];if(!list.length){await send("Hozircha xizmatlar ro'yxati mavjud emas. Operator bilan bog'laning.");return}const keyboard=[];for(let i=0;i<list.length;i+=2){const row=[{text:list[i].name,callback_data:"c:service:"+list[i].id}];if(list[i+1])row.push({text:list[i+1].name,callback_data:"c:service:"+list[i+1].id});keyboard.push(row)}await send("🔧 Qaysi xizmat kerak? Quyidan tanlang:",{reply_markup:{inline_keyboard:keyboard}})};
        if(cb?.id&&cb.data){
          const parts=String(cb.data).split(":");
          if(parts[0]==="c"&&parts[1]==="cancel"){await clearSession();await answer("Bekor qilindi");await send("Buyurtma bekor qilindi.",{reply_markup:menu});return json({success:true})}
          if(parts[0]==="c"&&parts[1]==="service"&&/^\d+$/.test(parts[2]||"")){
            const session=await getSession();if(!session||session.step!=="service"){await answer("Sessiya tugagan. Qaytadan boshlang.");return json({success:true})}
            const svc=await env.DB.prepare("SELECT id,name FROM services WHERE id=? AND status='Faol'").bind(Number(parts[2])).first();
            if(!svc){await answer("Xizmat topilmadi");await showServices();return json({success:true})}
            session.data.service=svc.name;await saveSession("address",session.data);await answer("Xizmat tanlandi");await send("📍 Buyurtma manzilini yozing (ko'cha va mo'ljal bilan):");return json({success:true})
          }
          if(parts[0]==="c"&&parts[1]==="confirm"){
            const session=await getSession();if(!session||session.step!=="confirm"){await answer("Buyurtma topilmadi");return json({success:true})}
            const d=session.data||{};if(!d.name||!d.phone||!d.service||!d.address){await answer("Ma'lumotlar to'liq emas");return json({success:true})}
            const saved=await env.DB.prepare("INSERT INTO orders(name,phone,service,address,details,status,created_at,source) VALUES(?,?,?,?,?,'Yangi',datetime('now'),'Telegram')").bind(d.name,d.phone,d.service,d.address,d.details||"").run();
            const id=saved.meta?.last_row_id;await ensureCustomer(d.name,d.phone,d.address);
            await env.DB.prepare("INSERT INTO customer_telegram(phone,chat_id,customer_name) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET chat_id=excluded.chat_id,customer_name=excluded.customer_name").bind(phone(d.phone),chatId,d.name).run();
            await clearSession();await answer("Buyurtma qabul qilindi");
            await send("✅ USTA24 buyurtmangiz qabul qilindi!\n\n🆔 #"+id+"\n👤 "+d.name+"\n📞 "+d.phone+"\n🔧 "+d.service+"\n📍 "+d.address+"\n📌 Holat: Yangi\n\nOperatorimiz tez orada siz bilan bog'lanadi.",{reply_markup:menu});
            await notifyAdmin("🆕 USTA24 — TELEGRAMDAN YANGI BUYURTMA\n\n🆔 #"+id+"\n👤 "+d.name+"\n📞 "+d.phone+"\n🔧 "+d.service+"\n📍 "+d.address+"\n📝 "+(d.details||"Yo'q")+"\n📌 Yangi");
            return json({success:true,orderId:id})
          }
          await answer("Tugma eskirgan. Menyudan qayta boshlang.");return json({success:true})
        }
        if(msg?.text){
          const textValue=str(msg.text,2000);
          if(textValue.startsWith("/start")){await clearSession();await send("Assalomu alaykum! 👋\n\nUSTA24 — Andijon shahrida uy va ofis uchun ustachilik xizmatlari.\n\nQuyidagi menyudan kerakli bo'limni tanlang.",{reply_markup:menu});return json({success:true})}
          if(textValue==="🛠 Buyurtma berish"||textValue==="/order"){await saveSession("name",{});await send("🛠 Yangi buyurtma\n\nIsmingizni yozing:",{reply_markup:{keyboard:[[{text:"❌ Bekor qilish"}]],resize_keyboard:true}});return json({success:true})}
          if(textValue==="❌ Bekor qilish"){await clearSession();await send("Buyurtma bekor qilindi.",{reply_markup:menu});return json({success:true})}
          if(textValue==="📦 Buyurtmalarim"){
            const link=await env.DB.prepare("SELECT phone FROM customer_telegram WHERE chat_id=? LIMIT 1").bind(chatId).first();
            if(!link?.phone){await send("Buyurtmalar tarixini ko'rish uchun avval bot orqali buyurtma bering va telefon raqamingizni tasdiqlang.",{reply_markup:menu});return json({success:true})}
            const r=await env.DB.prepare("SELECT id,service,status,created_at FROM orders WHERE replace(replace(phone,'+',''),' ','')=? OR phone=? ORDER BY id DESC LIMIT 5").bind(link.phone,link.phone).all(),rows=r.results||[];
            const out=rows.length? "📦 Oxirgi buyurtmalaringiz:\n\n"+rows.map(o=>"#"+o.id+" · "+o.service+"\nHolat: "+o.status+"\nSana: "+o.created_at).join("\n\n"):"Hozircha buyurtmalaringiz yo'q.";
            await send(out,{reply_markup:menu});return json({success:true})
          }
          if(textValue==="📞 Operator"){await saveSession("operator",{});await send("☎️ Operatorga xabar yuborish\n\nSavolingiz yoki murojaatingizni yozing. Operatorimizga yetkazamiz.",{reply_markup:{keyboard:[[{text:"❌ Bekor qilish"}]],resize_keyboard:true}});return json({success:true})}
          if(textValue==="🌐 USTA24 sayti"){await send("🌐 Rasmiy sayt:\nhttps://usta24-website.usta24andijon.workers.dev/",{reply_markup:menu});return json({success:true})}
          const session=await getSession();if(!session){await send("Menyudan «🛠 Buyurtma berish» tugmasini tanlang.",{reply_markup:menu});return json({success:true})}
          const d=session.data||{};
          if(session.step==="operator"){await notifyAdmin("📩 USTA24 BOT — MIJOZDAN XABAR\n\n👤 "+str(msg.from?.first_name,100)+"\n🔗 @"+str(msg.from?.username,100)+"\n🆔 Telegram ID: "+chatId+"\n\n"+textValue);await clearSession();await send("✅ Xabaringiz operatorga yuborildi. Tez orada javob beramiz.",{reply_markup:menu});return json({success:true})}
          if(session.step==="name"){if(textValue.length<2){await send("Ismingizni to'liqroq yozing:");return json({success:true})}d.name=textValue.slice(0,150);await saveSession("phone",d);await send("📱 Telefon raqamingizni yozing yoki kontaktni yuboring:",{reply_markup:{keyboard:[[{text:"📱 Telefon raqamimni yuborish",request_contact:true}],[{text:"❌ Bekor qilish"}]],resize_keyboard:true}});return json({success:true})}
          if(session.step==="phone"){const p=phone(textValue);if(!/^998\d{9}$/.test(p)){await send("Telefon noto'g'ri. Masalan: +998901234567. Yoki kontaktni yuboring.");return json({success:true})}d.phone="+"+p;await env.DB.prepare("INSERT INTO customer_telegram(phone,chat_id,customer_name) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET chat_id=excluded.chat_id,customer_name=excluded.customer_name").bind(p,chatId,d.name).run();await saveSession("service",d);await showServices();return json({success:true})}
          if(session.step==="address"){if(textValue.length<5){await send("Manzilni aniqroq yozing, ko'cha va mo'ljalni kiriting:");return json({success:true})}d.address=textValue.slice(0,300);await saveSession("details",d);await send("📝 Muammo tafsilotini yozing. Izoh bo'lmasa, «Yo'q» deb yozing:");return json({success:true})}
          if(session.step==="details"){d.details=textValue.slice(0,1500);await saveSession("confirm",d);await send("📋 Buyurtmani tekshiring:\n\n👤 "+d.name+"\n📞 "+d.phone+"\n🔧 "+d.service+"\n📍 "+d.address+"\n📝 "+d.details+"\n\nMa'lumotlar to'g'rimi?",{reply_markup:{inline_keyboard:[[{text:"✅ Buyurtmani tasdiqlash",callback_data:"c:confirm"}],[{text:"❌ Bekor qilish",callback_data:"c:cancel"}]]}});return json({success:true})}
          if(session.step==="service"){await send("Xizmat turini tugmalardan tanlang.");await showServices();return json({success:true})}
        }
        if(msg?.contact){
          const c=msg.contact;if(!msg.from||!c.user_id||Number(c.user_id)!==Number(msg.from.id)){await send("Iltimos, faqat o'zingizning telefon raqamingizni yuboring.");return json({success:true})}
          const p=phone(c.phone_number);if(!/^998\d{9}$/.test(p)){await send("Telefon raqami noto'g'ri. Qayta yuboring.");return json({success:true})}
          const session=await getSession();
          if(session?.step==="phone"){const d=session.data||{};d.phone="+"+p;await env.DB.prepare("INSERT INTO customer_telegram(phone,chat_id,customer_name) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET chat_id=excluded.chat_id,customer_name=excluded.customer_name").bind(p,chatId,d.name).run();await ensureCustomer(d.name,d.phone);await saveSession("service",d);await send("✅ Telefon raqamingiz qabul qilindi.");await showServices()}
          else{await env.DB.prepare("INSERT INTO customer_telegram(phone,chat_id,customer_name) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET chat_id=excluded.chat_id,customer_name=excluded.customer_name").bind(p,chatId,str(msg.from.first_name,100)).run();await ensureCustomer(str(msg.from.first_name,100),"+"+p);await send("✅ Telefon raqamingiz tasdiqlandi.",{reply_markup:menu})}
          return json({success:true})
        }
        return json({success:true});
      }

      // WORKER TELEGRAM WEBHOOK
      if (path === "/api/worker-telegram-webhook" && method === "POST") {
        const received = str(request.headers.get("X-Telegram-Bot-Api-Secret-Token"));
        const expected = str(env.WORKER_BOT_WEBHOOK_SECRET);
        if (!expected || received !== expected) return json({ success: false, error: "Webhook ruxsati yo'q" }, 403);
        const update = await body();
        const msg = update?.message;
        if (msg?.chat?.id && String(msg.text || "").startsWith("/start")) {
          await workerTG(String(msg.chat.id), "Assalomu alaykum! USTA 24 ustalar botiga xush kelibsiz.\n\nBuyurtmalarni olish uchun saytda ro'yxatdan o'tgan telefon raqamingizni tasdiqlang.", {
            reply_markup: { keyboard: [[{ text: "📱 Telefon raqamimni yuborish", request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }
          });
          return json({ success: true });
        }
        if (msg?.chat?.id && msg.contact) {
          if (!msg.from || !msg.contact.user_id || Number(msg.contact.user_id) !== Number(msg.from.id)) {
            await workerTG(String(msg.chat.id), "Iltimos, faqat o'zingizning telefon raqamingizni yuboring.");
            return json({ success: true });
          }
          const p = phone(msg.contact.phone_number);
          const list = await env.DB.prepare("SELECT id, name, phone FROM ustalar WHERE status = 'Faol'").all();
          const w = (list.results || []).find(x => phone(x.phone) === p);
          if (!w) { await workerTG(String(msg.chat.id), "❌ Telefon raqamingiz faol ustalar ro'yxatidan topilmadi. Admin bilan bog'laning."); return json({ success: true }); }
          await env.DB.prepare("UPDATE ustalar SET telegram_chat_id = ? WHERE id = ?").bind(String(msg.chat.id), w.id).run();
          await workerTG(String(msg.chat.id), `✅ Telefon tasdiqlandi!\n👨‍🔧 Usta: ${w.name}\n📞 ${w.phone}\n\nBuyurtmalar shu botga keladi.`, { reply_markup: { remove_keyboard: true } });
          return json({ success: true });
        }
        const cb = update?.callback_query;
        if (cb?.id && cb?.from?.id && cb?.data) {
          const parts = String(cb.data).split(":");
          const action = parts[1];
          const id = Number(parts[2]);
          const statusMap = { accept: "Qabul qilindi", start: "Bajarilmoqda", done: "Tugallandi" };
          const answer = async text => {
            if (!workerBotToken) return;
            try {
              await fetch(`https://api.telegram.org/bot${workerBotToken}/answerCallbackQuery`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ callback_query_id: cb.id, text, show_alert: false })
              });
            } catch (e) { console.error("Telegram callback answer error", e); }
          };
          if (parts.length !== 3 || parts[0] !== "w" || !Number.isInteger(id) || id < 1 || (!statusMap[action] && action !== "pay")) { await answer("Buyruq noto'g'ri."); return json({ success: true }); }
          const worker = await env.DB.prepare("SELECT id, name, phone FROM ustalar WHERE telegram_chat_id = ? AND status = 'Faol' LIMIT 1").bind(String(cb.from.id)).first();
          if (!worker) { await answer("Siz faol usta sifatida topilmadingiz."); return json({ success: true }); }
          const order = await getOrder(id);
          if (!order || (Number(order.worker_id || 0) !== Number(worker.id) && (!order.worker_phone || phone(order.worker_phone) !== phone(worker.phone)))) { await answer("Bu buyurtma sizga biriktirilmagan."); return json({ success: true }); }
          if (action === "pay") {
            if (order.status !== "Tugallandi") { await answer("Avval ish tugallanishi kerak."); return json({success:true}); }
            const finance = await env.DB.prepare("SELECT * FROM order_finances WHERE order_id=?").bind(id).first();
            if (!finance) { await answer("Komissiya to'lovi qayd etildi.");
            if (cb.message?.chat?.id && cb.message?.message_id) {
              try { await fetch(`https://api.telegram.org/bot${workerBotToken}/editMessageReplyMarkup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }) }); } catch (e) { console.error("Payment button cleanup error", e); }
            } return json({success:true}); }
            if (finance.payment_status === "To'landi") { await answer("Bu komissiya avval to'langan."); return json({success:true}); }
            const paidAt = new Date().toISOString();
            const result = await env.DB.prepare("UPDATE order_finances SET payment_status='To''landi',payment_method='Usta orqali Telegram',paid_at=? WHERE order_id=? AND payment_status='Kutilmoqda'").bind(paidAt,id).run();
            if (Number(result.meta?.changes || 0) !== 1) { await answer("To'lov holati o'zgargan. Yangilang."); return json({success:true}); }
            await answer("Komissiya to'lovi qayd etildi.");
            await notifyAdmin(`💵 USTA KOMISSIYANI TOPSHIRDI\n🆔 Buyurtma #${id}\n👨‍🔧 Usta: ${worker.name}\n💰 Komissiya: ${num(finance.commission_amount).toLocaleString("uz-UZ")} so'm\n🕒 ${paidAt}`);
            await workerTG(String(cb.from.id), `✅ Buyurtma #${id} uchun ${num(finance.commission_amount).toLocaleString("uz-UZ")} so'm komissiya to'lovi qayd etildi. Rahmat!`);
            return json({success:true,status:"To'landi"});
          }
          const allowed = { accept: ["Ustaga biriktirildi"], start: ["Qabul qilindi"], done: ["Bajarilmoqda"] };
          if (!allowed[action].includes(str(order.status))) { await answer("Buyurtma holati o'zgargan yoki bu amal mumkin emas."); return json({ success: true }); }
          if (action === "done") {
            const completed = await completeOrder(id, worker.id);
            if (!completed.ok) { await answer(completed.error); await workerTG(String(cb.from.id), `⚠️ ${completed.error}\nAdmin buyurtma narxini kiritishi kerak.`); return json({ success: true }); }
          } else {
            const changed = await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ? AND COALESCE(worker_id,0) = ? AND status = ?").bind(statusMap[action], id, Number(order.worker_id || 0), str(order.status)).run();
            if (Number(changed.meta?.changes || 0) !== 1) { await answer("Buyurtma holati boshqa joyda o'zgargan. Yangilang."); return json({ success: true }); }
          }
          await answer("Holat yangilandi: " + statusMap[action]);
          const next = { accept: [[{ text: "🚧 Ishni boshlash", callback_data: `w:start:${id}` }]], start: [[{ text: "🏁 Ish tugadi", callback_data: `w:done:${id}` }]], done: [] };
          if (cb.message?.chat?.id && cb.message?.message_id) {
            try { await fetch(`https://api.telegram.org/bot${workerBotToken}/editMessageReplyMarkup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: next[action] } }) }); } catch (e) { console.error(e); }
          }
          await notifyCustomer(order.phone, `📢 USTA 24 — BUYURTMANGIZ HOLATI YANGILANDI\n\n🆔 Buyurtma: #${id}\n🔧 Xizmat: ${order.service}\n📌 Holat: ${statusMap[action]}\n👨‍🔧 Usta: ${worker.name}`);
          await notifyAdmin(`👨‍🔧 USTA BUYURTMA HOLATINI O'ZGARTIRDI\n🆔 #${id}\n👨‍🔧 ${worker.name}\n📌 ${statusMap[action]}`);
          if (action === "done") {
            const commission = Math.round(num(order.price) * 0.10);
            await workerTG(String(cb.from.id), `🏁 BUYURTMA #${id} TUGALLANDI\n💰 Ish narxi: ${num(order.price).toLocaleString("uz-UZ")} so‘m\n📊 USTA24 komissiyasi (10%): ${commission.toLocaleString("uz-UZ")} so‘m\n📌 To‘lov holati: KUTILMOQDA\n\nKomissiya pulini USTA24 ga topshirganingizdan keyin quyidagi tugmani bosing.`, { reply_markup: { inline_keyboard: [[{ text: `💵 ${commission.toLocaleString("uz-UZ")} so‘m — KOMISSIYANI TO‘LADIM`, callback_data: `w:pay:${id}` }]] } });
          } else {
            await workerTG(String(cb.from.id), `✅ Buyurtma #${id} holati: ${statusMap[action]}`);
          }
          return json({ success: true, status: statusMap[action] });
        }
        return json({ success: true });
      }

      // PUBLIC ORDER FORM
      if (path === "/api/order" && method === "POST") {
        const d = await body();
        if (!d) return json({ success: false, error: "Ma'lumot noto'g'ri" }, 400);
        const name = str(d.name, 150), rawPhone = str(d.phone, 40), service = str(d.service, 150), address = str(d.address, 300), details = str(d.details, 2000);
        if (!name || !rawPhone || !service || !address) return json({ success: false, error: "Ism, telefon, xizmat va manzil majburiy" }, 400);
        const phoneDigits = rawPhone.replace(/\D/g, "");
        if (!/^998\d{9}$/.test(phoneDigits)) return json({ success: false, error: "Faqat O‘zbekiston raqami qabul qilinadi: +998 dan keyin 9 ta raqam kiriting." }, 400);
        const uzPhone = "+" + phoneDigits;
        const saved = await env.DB.prepare(`INSERT INTO orders (name, phone, service, address, details, status, created_at, source)
          VALUES (?, ?, ?, ?, ?, 'Yangi', datetime('now'), 'Veb-sayt')`).bind(name, uzPhone, service, address, details).run();
        const id = saved.meta?.last_row_id;
        await ensureCustomer(name, uzPhone, address);
        const adminNotified = await notifyAdmin(`🆕 USTA24 — YANGI BUYURTMA\n\n🆔 #${id}\n👤 ${name}\n📞 ${uzPhone}\n🔧 ${service}\n📍 ${address}\n📝 ${details || "Yo'q"}\n📌 Yangi`);
        const customerNotified = await notifyCustomer(uzPhone, `✅ USTA 24 — BUYURTMANGIZ QABUL QILINDI\n🆔 #${id}\n🔧 ${service}\n📌 Yangi`);
        return json({ success: true, message: "Buyurtma saqlandi", orderId: id, adminNotified, customerNotified });
      }

      if (path === "/api/public-settings" && method === "GET") {
        const r = await env.DB.prepare("SELECT setting_key,setting_value FROM app_settings WHERE setting_key IN ('public_phone','telegram_channel','customer_bot_url','website_url','public_address','admin_telegram')").all();
        return json({success:true,settings:Object.fromEntries((r.results||[]).map(x=>[x.setting_key,x.setting_value]))});
      }

      // PUBLIC SITE CONTENT, GALLERY AND REVIEWS
      if (path === "/api/site-content" && method === "GET") {
        const r = await env.DB.prepare("SELECT content_key,content_value FROM site_content").all();
        return json({success:true,content:Object.fromEntries((r.results||[]).map(x=>[x.content_key,x.content_value]))});
      }
      if (path === "/api/gallery" && method === "GET") {
        const r = await env.DB.prepare("SELECT id,title,description,image_url,category,created_at FROM work_gallery ORDER BY id DESC LIMIT 60").all();
        return json({success:true,items:r.results||[]});
      }
      if (path === "/api/reviews" && method === "GET") {
        const r = await env.DB.prepare("SELECT id,customer_name,rating,comment FROM reviews WHERE status='Tasdiqlandi' ORDER BY id DESC LIMIT 30").all();
        return json({success:true,reviews:r.results||[]});
      }
      if (path === "/api/reviews" && method === "POST") {
        const d=await body(), name=str(d?.customer_name,150), p=str(d?.phone,40), rating=num(d?.rating,0), comment=str(d?.comment,2000);
        if(!name || rating<1 || rating>5 || comment.length<5) return json({success:false,error:"Ism, 1–5 baho va kamida 5 belgili izoh kiriting"},400);
        const r=await env.DB.prepare("INSERT INTO reviews(customer_name,phone,rating,comment,status) VALUES(?,?,?,?,'Kutilmoqda')").bind(name,p,rating,comment).run();
        await notifyAdmin(`⭐ Yangi mijoz izohi (#${r.meta?.last_row_id})\n${name} — ${rating}/5\n${comment}`);
        return json({success:true,message:"Izohingiz moderator tasdig'idan so'ng saytda ko'rinadi"});
      }

      // PUBLIC ACTIVE SERVICES
      if (path === "/api/services" && method === "GET") {
        const r = await env.DB.prepare("SELECT id,name,description FROM services WHERE status = 'Faol' ORDER BY name COLLATE NOCASE").all();
        return json({ success: true, services: r.results || [] });
      }

      // PUBLIC ACTIVE WORKERS
      if (path === "/api/ustalar" && method === "GET") {
        const r = await env.DB.prepare("SELECT id,name,phone,specialty,status,photo_url,experience_years,bio FROM ustalar WHERE status = 'Faol' ORDER BY id DESC").all();
        return json({ success: true, ustalar: r.results || [] });
      }

      // ADMIN AUTH FOR ALL ADMIN ROUTES
      if (path.startsWith("/api/admin/") && !adminOK()) return json({ success: false, error: "Ruxsat yo'q. Admin parolini tekshiring." }, 401);

      // FREE IMAGE STORAGE: GitHub repository uploads (no paid R2 required)
      if (path === "/api/admin/upload" && method === "POST") {
        if (!env.GITHUB_TOKEN) return json({success:false,error:"GitHub token sozlanmagan. Cloudflare Worker Secret: GITHUB_TOKEN kerak."},503);
        const d=await body();
        const mime=str(d?.mime,80), base64=str(d?.base64,4_300_000), folder=["workers","gallery","site"].includes(str(d?.folder,20))?str(d.folder,20):"site";
        if(!/^image\/(jpeg|png|webp|gif)$/.test(mime)) return json({success:false,error:"Faqat JPG, PNG, WEBP yoki GIF rasm yuklang."},400);
        if(!base64 || base64.length>4_300_000) return json({success:false,error:"Rasm hajmi 3 MB dan oshmasin."},413);
        const ext=({ "image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif" })[mime];
        const key=crypto.randomUUID()+"."+ext, filePath="uploads/"+folder+"/"+key;
        try {
          const gh=await fetch("https://api.github.com/repos/usta24andijon-cell/usta24-website/contents/"+filePath,{
            method:"PUT",headers:{"Authorization":"Bearer "+env.GITHUB_TOKEN,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json"},
            body:JSON.stringify({message:"Upload USTA24 image "+key,content:base64,branch:"main"})
          });
          const responseText=await gh.text();
          let result={};
          try { result=responseText?JSON.parse(responseText):{}; }
          catch { result={message:responseText.slice(0,260)||"GitHub javobi JSON emas"}; }
          if(!gh.ok) return json({success:false,error:"GitHub HTTP "+gh.status+": "+String(result?.message||"Rasmni saqlab bo‘lmadi").slice(0,260)},502);
          if(!result.content?.download_url && !result.content?.path) return json({success:false,error:"GitHub faylni saqlaganini tasdiqlamadi: "+String(result?.message||"Javob noto‘g‘ri").slice(0,220)},502);
          return json({success:true,url:"https://raw.githubusercontent.com/usta24andijon-cell/usta24-website/main/"+filePath,path:filePath});
        } catch(e) { console.error("GitHub image upload error",e); return json({success:false,error:"GitHub bilan aloqa xatosi: "+String(e?.message||e||"noma'lum xato").slice(0,220)},502); }
      }

      // DASHBOARD STATS
      if (path === "/api/admin/stats" && method === "GET") {
        await syncCompletedCommissions();
        const orders = await env.DB.prepare(`SELECT COUNT(*) total,
          SUM(CASE WHEN status='Yangi' THEN 1 ELSE 0 END) new_orders,
          SUM(CASE WHEN status IN ('Qabul qilindi','Ustaga biriktirildi','Bajarilmoqda') THEN 1 ELSE 0 END) in_progress,
          SUM(CASE WHEN status='Tugallandi' THEN 1 ELSE 0 END) completed,
          SUM(CASE WHEN date(created_at)=date('now') THEN 1 ELSE 0 END) today_orders,
          SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now') THEN 1 ELSE 0 END) month_orders
          FROM orders`).first();
        const fin = await env.DB.prepare(`SELECT COALESCE(SUM(commission_amount),0) revenue,
          COALESCE(SUM(CASE WHEN payment_status='To''landi' THEN commission_amount ELSE 0 END),0) paid,
          COALESCE(SUM(CASE WHEN payment_status='Kutilmoqda' THEN commission_amount ELSE 0 END),0) pending
          FROM order_finances`).first();
        const exp = await env.DB.prepare("SELECT COALESCE(SUM(amount),0) total FROM expenses").first();
        const revenue = num(fin?.revenue), expenses = num(exp?.total);
        return json({ success: true, stats: {
          total: num(orders?.total), new_orders: num(orders?.new_orders), in_progress: num(orders?.in_progress), completed: num(orders?.completed),
          today_orders: num(orders?.today_orders), month_orders: num(orders?.month_orders),
          commission_revenue: revenue, commission_paid: num(fin?.paid), commission_pending: num(fin?.pending), expenses,
          profit: revenue - expenses
        }});
      }

      // ORDERS: LIST + MANUAL CREATE
      if (path === "/api/admin/orders" && method === "GET") {
        await syncCompletedCommissions();
        const r = await env.DB.prepare(`SELECT o.*, f.order_price AS finance_price, f.commission_rate, f.commission_amount,
          f.payment_status AS commission_payment_status, f.payment_method, f.paid_at
          FROM orders o LEFT JOIN order_finances f ON f.order_id=o.id ORDER BY o.id DESC`).all();
        return json({ success: true, orders: r.results || [] });
      }
      if (path === "/api/admin/orders" && method === "POST") {
        const d = await body();
        const name = str(d?.name,150), rawPhone = str(d?.phone,40), service = str(d?.service,150), address = str(d?.address,300);
        const details = str(d?.details,2000), source = str(d?.source || "Boshqa",40);
        if (!name || !rawPhone || !service || !address) return json({ success:false,error:"Ism, telefon, xizmat va manzil majburiy" },400);
        const phoneDigits = phone(rawPhone);
        if (!/^998\d{9}$/.test(phoneDigits)) return json({success:false,error:"Faqat O‘zbekiston telefon raqami: +998 va 9 ta raqam kiriting."},400);
        const uzPhone = "+" + phoneDigits;
        const allowedSources = ["Instagram","Telegram","Telefon","Veb-sayt","Boshqa"];
        if (!allowedSources.includes(source)) return json({success:false,error:"Buyurtma manbasi noto'g'ri"},400);
        const r = await env.DB.prepare(`INSERT INTO orders (name,phone,service,address,details,status,created_at,source)
          VALUES (?,?,?,?,?,'Yangi',datetime('now'),?)`).bind(name,uzPhone,service,address,details,source).run();
        await ensureCustomer(name,uzPhone,address);
        await notifyAdmin(`🆕 USTA24 — ADMIN YANGI BUYURTMA\n#${r.meta?.last_row_id}\n${name}\n${uzPhone}\n${service}\nManba: ${source}`);
        return json({success:true,id:r.meta?.last_row_id,message:"Buyurtma qo'shildi"});
      }

      // ORDER UPDATE / DELETE
      let m = path.match(/^\/api\/admin\/orders\/(\d+)$/);
      if (m && ["PATCH","DELETE"].includes(method)) {
        const id = Number(m[1]);
        const order = await getOrder(id);
        if (!order) return json({success:false,error:"Buyurtma topilmadi"},404);
        const existingFinance = await env.DB.prepare("SELECT * FROM order_finances WHERE order_id=?").bind(id).first();
        if (existingFinance?.payment_status === "To'landi") return json({success:false,error:"Komissiya to'langan. Buyurtma yopilgan va endi tahrirlanmaydi."},409);
        if (method === "DELETE") {
          if (existingFinance) return json({success:false,error:"Moliyaviy yozuvi mavjud buyurtmani o'chirib bo'lmaydi. Bekor qilingan holatiga o'tkazing."},409);
          await env.DB.prepare("DELETE FROM orders WHERE id=?").bind(id).run();
          return json({success:true,message:"Buyurtma o'chirildi"});
        }
        const d = await body();
        if (!d) return json({success:false,error:"Ma'lumot noto'g'ri"},400);
        // Assign a worker by unique database ID to avoid selecting the wrong worker when names repeat.
        if (d.worker_id !== undefined || d.worker_name !== undefined || d.worker_phone !== undefined) {
          if (["Tugallandi","Bekor qilindi"].includes(order.status)) return json({success:false,error:"Tugallangan yoki bekor qilingan buyurtmaga usta biriktirib bo'lmaydi."},409);
          if (num(order.price,0) <= 0) return json({success:false,error:"Avval admin buyurtma narxini kiritsin, keyin ustaga biriktiring."},400);
          const workerId = num(d.worker_id,0);
          const wn = str(d.worker_name,150), wp = str(d.worker_phone,40);
          const w = workerId > 0
            ? await env.DB.prepare("SELECT id,name,phone,telegram_chat_id FROM ustalar WHERE id=? AND status='Faol' LIMIT 1").bind(workerId).first()
            : await env.DB.prepare("SELECT id,name,phone,telegram_chat_id FROM ustalar WHERE name=? AND phone=? AND status='Faol' LIMIT 1").bind(wn,wp).first();
          if (!w) return json({success:false,error:"Faol usta topilmadi"},404);
          const expectedWorkerId = d.expected_worker_id === undefined ? Number(order.worker_id || 0) : num(d.expected_worker_id,-1);
          if (expectedWorkerId < 0 || expectedWorkerId !== Number(order.worker_id || 0)) return json({success:false,error:"Buyurtma boshqa joyda o'zgargan. Ro'yxatni yangilang."},409);
          if (Number(order.worker_id || 0) === Number(w.id) && order.status === "Ustaga biriktirildi") return json({success:true,message:"Bu usta allaqachon biriktirilgan",worker_name:w.name,worker_phone:w.phone,status:order.status,workerNotified:Boolean(w.telegram_chat_id),unchanged:true});
          const assigned = await env.DB.prepare("UPDATE orders SET worker_id=?,worker_name=?,worker_phone=?,status='Ustaga biriktirildi' WHERE id=? AND COALESCE(worker_id,0)=? AND status NOT IN ('Tugallandi','Bekor qilindi')").bind(w.id,w.name,w.phone,id,expectedWorkerId).run();
          if (Number(assigned.meta?.changes || 0) !== 1) return json({success:false,error:"Buyurtma bir vaqtning o'zida o'zgartirildi. Yangilab qayta urinib ko'ring."},409);
          await notifyCustomer(order.phone,`👨‍🔧 USTA 24 — SIZGA USTA BIRIKTIRILDI\nBuyurtma #${id}\nXizmat: ${order.service}\nUsta: ${w.name}\nTelefon: ${w.phone}`);
          const workerNotified = w.telegram_chat_id ? await workerTG(w.telegram_chat_id,`🔔 YANGI BUYURTMA #${id}\nMijoz: ${order.name}\nTelefon: ${order.phone}\nXizmat: ${order.service}\nManzil: ${order.address}\nIzoh: ${order.details || "Yo'q"}\nNarx: ${num(order.price).toLocaleString("uz-UZ")} so'm\n\nHolatni tugma orqali yangilang.`,{reply_markup:{inline_keyboard:[[{text:"✅ Buyurtmani qabul qilish",callback_data:`w:accept:${id}`}]]}}) : false;
          await notifyAdmin(`👷 Buyurtma #${id} ${w.name} ustaga biriktirildi. Telegram: ${workerNotified ? "yuborildi" : "bog'lanmagan"}`);
          return json({success:true,message:workerNotified?"Usta biriktirildi va Telegram xabari yuborildi":"Usta biriktirildi, lekin Telegram xabari yuborilmadi. Usta botni /start qilib telefonini tasdiqlashi kerak.",worker_name:w.name,worker_phone:w.phone,status:"Ustaga biriktirildi",workerNotified});
        }
        const updates = [];
        if (d.name !== undefined) updates.push(["name",str(d.name,150)]);
        if (d.phone !== undefined) { const pd=phone(d.phone); if(!/^998\d{9}$/.test(pd)) return json({success:false,error:"Faqat O‘zbekiston telefon raqami: +998 va 9 ta raqam kiriting."},400); updates.push(["phone","+"+pd]); }
        if (d.service !== undefined) updates.push(["service",str(d.service,150)]);
        if (d.address !== undefined) updates.push(["address",str(d.address,300)]);
        if (d.details !== undefined) updates.push(["details",str(d.details,2000)]);
        if (d.source !== undefined) {
          const src = str(d.source,40);
          if (!["Instagram","Telegram","Telefon","Veb-sayt","Boshqa","Noma'lum"].includes(src)) return json({success:false,error:"Manba noto'g'ri"},400);
          updates.push(["source",src]);
        }
        if (d.price !== undefined) {
          const price = num(d.price,-1);
          if (price < 0) return json({success:false,error:"Narx 0 dan kichik bo'lmasligi kerak"},400);
          const finance = await env.DB.prepare("SELECT * FROM order_finances WHERE order_id=?").bind(id).first();
          if (finance?.payment_status === "To'landi" && price !== num(finance.order_price)) return json({success:false,error:"Komissiya to'langan. Narxni o'zgartirish uchun avval moliyaviy yozuvni tekshiring."},409);
          updates.push(["price",price]);
        }
        if (d.status !== undefined) {
          const allowed = ["Yangi","Qabul qilindi","Ustaga biriktirildi","Bajarilmoqda","Tugallandi","Bekor qilindi"];
          if (!allowed.includes(d.status)) return json({success:false,error:"Buyurtma holati noto'g'ri"},400);
          if (order.status === "Tugallandi" && d.status !== "Tugallandi") return json({success:false,error:"Tugallangan buyurtma yopilgan. Holatini qayta ochib bo'lmaydi."},409);
          if (d.status === "Tugallandi") {
            // Komissiya faqat yangi yakunlanayotgan buyurtmaga hisoblanadi.
            // Avvaldan Tugallandi bo'lgan eski buyurtmalarga keyin narx kiritilishi
            // avtomatik komissiya yaratmasligi kerak.
            for (const [k,v] of updates) {
              await env.DB.prepare(`UPDATE orders SET ${k}=? WHERE id=?`).bind(v,id).run();
            }
            if (order.status === "Tugallandi") {
              return json({success:true,message:"Buyurtma avvaldan tugallangan. Eski buyurtmaga komissiya avtomatik hisoblanmadi.",order:await getOrder(id)});
            }
            const done = await completeOrder(id);
            if (!done.ok) return json({success:false,error:done.error},400);
            await notifyCustomer(order.phone,`✅ USTA 24 — BUYURTMANGIZ TUGALLANDI\nBuyurtma #${id}\nXizmat: ${order.service}`);
            await notifyAdmin(`🏁 BUYURTMA TUGALLANDI\n🆔 #${id}\n👤 ${order.name}\n🔧 ${order.service}\n💰 Komissiya: ${done.commission.toLocaleString("uz-UZ")} so'm`);
            return json({success:true,message:"Buyurtma tugallandi, komissiya hisoblandi",commission:done.commission});
          }
          updates.push(["status",d.status]);
        }
        for (const [k,v] of updates) await env.DB.prepare(`UPDATE orders SET ${k}=? WHERE id=?`).bind(v,id).run();
        const fresh = await getOrder(id);
        if (d.name !== undefined || d.phone !== undefined || d.address !== undefined) await ensureCustomer(fresh.name,fresh.phone,fresh.address);
        if (d.price !== undefined) {
          if (fresh.worker_id && num(d.price,0) > 0) {
            const assignedWorker = await env.DB.prepare("SELECT telegram_chat_id FROM ustalar WHERE id=? AND status='Faol' LIMIT 1").bind(Number(fresh.worker_id)).first();
            if (assignedWorker?.telegram_chat_id) await workerTG(assignedWorker.telegram_chat_id, `💰 BUYURTMA #${id} NARXI ADMIN TOMONIDAN BELGILANDI\nNarx: ${num(d.price).toLocaleString("uz-UZ")} so'm\nKomissiya (10%): ${Math.round(num(d.price)*0.10).toLocaleString("uz-UZ")} so'm`);
          }
          const f = await env.DB.prepare("SELECT * FROM order_finances WHERE order_id=?").bind(id).first();
          if (f && f.payment_status !== "To'landi") {
            const commission = Math.round(num(d.price) * 0.10);
            await env.DB.prepare("UPDATE order_finances SET order_price=?,commission_amount=?,commission_rate=10 WHERE order_id=?").bind(num(d.price),commission,id).run();
          }
          if (fresh.status === "Tugallandi" && num(d.price) > 0) {
            if (!f) await completeOrder(id);
            else if (f.payment_status !== "To'landi") {
              const commission = Math.round(num(d.price) * 0.10);
              await env.DB.prepare("UPDATE order_finances SET order_price=?,commission_rate=10,commission_amount=? WHERE order_id=? AND payment_status <> 'To''landi'")
                .bind(num(d.price), commission, id).run();
            }
          }
        }
        if (d.status !== undefined) await notifyCustomer(fresh.phone,`📢 USTA 24 — BUYURTMANGIZ HOLATI\nBuyurtma #${id}\nHolat: ${fresh.status}`);
        await notifyAdmin(`✏️ BUYURTMA YANGILANDI\n🆔 #${id}\n👤 ${fresh.name}\n🔧 ${fresh.service}\n📌 ${fresh.status}`);
        return json({success:true,message:"Buyurtma yangilandi",order:await getOrder(id)});
      }

      // WORKERS
      if (path === "/api/admin/ustalar" && method === "GET") {
        const r = await env.DB.prepare("SELECT id,name,phone,specialty,status,created_at,telegram_chat_id,photo_url,experience_years,bio FROM ustalar ORDER BY id DESC").all();
        return json({success:true,ustalar:r.results||[]});
      }
      if (path === "/api/admin/ustalar" && method === "POST") {
        const d=await body(), name=str(d?.name,150), p=str(d?.phone,40), specialty=str(d?.specialty,150), status=str(d?.status||"Faol"), photo=str(d?.photo_url,1000), exp=Math.max(0,Math.min(80,num(d?.experience_years))), bio=str(d?.bio,1500);
        if(!name||!p) return json({success:false,error:"Usta ismi va telefoni kerak"},400);
        if(!["Faol","Nofaol"].includes(status)) return json({success:false,error:"Holat noto'g'ri"},400);
        const r=await env.DB.prepare("INSERT INTO ustalar(name,phone,specialty,status,photo_url,experience_years,bio) VALUES(?,?,?,?,?,?,?)").bind(name,p,specialty,status,photo,exp,bio).run();
        return json({success:true,id:r.meta?.last_row_id});
      }
      m=path.match(/^\/api\/admin\/ustalar\/(\d+)$/);
      if(m && ["PATCH","DELETE"].includes(method)){
        const id=Number(m[1]), w=await env.DB.prepare("SELECT id FROM ustalar WHERE id=?").bind(id).first();
        if(!w) return json({success:false,error:"Usta topilmadi"},404);
        if(method==="DELETE"){
          await env.DB.prepare("UPDATE ustalar SET status='Nofaol' WHERE id=?").bind(id).run();
          return json({success:true,message:"Usta nofaol qilindi; tarixiy buyurtmalar saqlandi"});
        }
        const d=await body(), name=str(d?.name,150), p=str(d?.phone,40), specialty=str(d?.specialty,150), status=str(d?.status||"Faol"), photo=str(d?.photo_url,1000), exp=Math.max(0,Math.min(80,num(d?.experience_years))), bio=str(d?.bio,1500);
        if(!name||!p||!["Faol","Nofaol"].includes(status)) return json({success:false,error:"Ism, telefon yoki holat noto'g'ri"},400);
        await env.DB.prepare("UPDATE ustalar SET name=?,phone=?,specialty=?,status=?,photo_url=?,experience_years=?,bio=? WHERE id=?").bind(name,p,specialty,status,photo,exp,bio,id).run();
        return json({success:true,message:"Usta yangilandi"});
      }

      // CUSTOMERS AND HISTORY
      if (path === "/api/admin/customers" && method === "GET") {
        const r=await env.DB.prepare(`SELECT c.id,c.name,c.phone,c.address,c.notes,c.created_at,
          COUNT(o.id) order_count, COALESCE(SUM(CASE WHEN o.status='Tugallandi' THEN 1 ELSE 0 END),0) completed_count,
          MAX(o.created_at) last_order_at
          FROM customers c LEFT JOIN orders o ON replace(replace(replace(o.phone,'+',''),' ',''),'-','') LIKE '%' || c.phone
          GROUP BY c.id ORDER BY last_order_at DESC`).all();
        return json({success:true,customers:r.results||[]});
      }
      m=path.match(/^\/api\/admin\/customers\/([^/]+)\/orders$/);
      if(m && method==="GET"){
        const p=decodeURIComponent(m[1]);
        const r=await env.DB.prepare("SELECT * FROM orders WHERE phone=? OR replace(replace(replace(phone,'+',''),' ',''),'-','')=? ORDER BY id DESC").bind(p,phone(p)).all();
        return json({success:true,orders:r.results||[]});
      }

      // SERVICES CRUD
      if(path==="/api/admin/services" && method==="GET") { const r=await env.DB.prepare("SELECT * FROM services ORDER BY id DESC").all(); return json({success:true,services:r.results||[]}); }
      if(path==="/api/admin/services" && method==="POST") {
        const d=await body(), name=str(d?.name,150), description=str(d?.description,1000), status=str(d?.status||"Faol");
        if(!name) return json({success:false,error:"Xizmat nomi kerak"},400);
        if(!["Faol","Nofaol"].includes(status)) return json({success:false,error:"Holat noto'g'ri"},400);
        try { const r=await env.DB.prepare("INSERT INTO services(name,description,status) VALUES(?,?,?)").bind(name,description,status).run(); return json({success:true,id:r.meta?.last_row_id}); }
        catch { return json({success:false,error:"Bu xizmat avvaldan mavjud"},409); }
      }
      m=path.match(/^\/api\/admin\/services\/(\d+)$/);
      if(m && ["PATCH","DELETE"].includes(method)){
        const id=Number(m[1]);
        if(method==="DELETE"){await env.DB.prepare("UPDATE services SET status='Nofaol' WHERE id=?").bind(id).run();return json({success:true});}
        const d=await body(), name=str(d?.name,150), description=str(d?.description,1000), status=str(d?.status||"Faol");
        if(!name||!["Faol","Nofaol"].includes(status)) return json({success:false,error:"Ma'lumot noto'g'ri"},400);
        await env.DB.prepare("UPDATE services SET name=?,description=?,status=? WHERE id=?").bind(name,description,status,id).run(); return json({success:true});
      }

      // FINANCE SUMMARY, COMMISSIONS, CASH COLLECTION
      if(path==="/api/admin/finance" && method==="GET"){
        await syncCompletedCommissions();
        const summary=await env.DB.prepare(`SELECT COALESCE(SUM(commission_amount),0) revenue,
          COALESCE(SUM(CASE WHEN payment_status='To''landi' THEN commission_amount ELSE 0 END),0) paid,
          COALESCE(SUM(CASE WHEN payment_status='Kutilmoqda' THEN commission_amount ELSE 0 END),0) pending FROM order_finances`).first();
        const expenses=await env.DB.prepare("SELECT COALESCE(SUM(amount),0) total FROM expenses").first();
        const rows=await env.DB.prepare(`SELECT f.*,o.name customer_name,o.phone,o.service,o.worker_name,o.worker_phone,o.status order_status,o.created_at,u.telegram_chat_id worker_telegram_chat_id
          FROM order_finances f JOIN orders o ON o.id=f.order_id LEFT JOIN ustalar u ON u.id=o.worker_id ORDER BY f.id DESC`).all();
        const revenue=num(summary?.revenue), paid=num(summary?.paid), pending=num(summary?.pending), expenseTotal=num(expenses?.total);
        return json({success:true,summary:{revenue,paid,pending,expenses:expenseTotal,profit:paid-expenseTotal,cash_profit:paid-expenseTotal,expected_profit:revenue-expenseTotal},commissions:rows.results||[]});
      }
      m=path.match(/^\/api\/admin\/finance\/commissions\/(\d+)$/);
      if(m && method==="PATCH"){
        const id=Number(m[1]), d=await body(), status=str(d?.payment_status);
        if(status!=="To'landi") return json({success:false,error:"Komissiya to'lovi qaytarib bekor qilinmaydi."},400);
        const f=await env.DB.prepare("SELECT * FROM order_finances WHERE order_id=?").bind(id).first();
        if(!f) return json({success:false,error:"Komissiya topilmadi"},404);
        if(f.payment_status==="To'landi") return json({success:false,error:"Komissiya avval to'langan. Buyurtma yopiq."},409);
        await env.DB.prepare("UPDATE order_finances SET payment_status='To''landi',payment_method='Naqd',paid_at=? WHERE order_id=? AND payment_status='Kutilmoqda'").bind(new Date().toISOString(),id).run();
        await notifyAdmin(`💵 KOMISSIYA TO'LANDI\n🆔 Buyurtma #${id}\n💰 ${num(f.commission_amount).toLocaleString("uz-UZ")} so'm\n🔒 Buyurtma tahrirlash uchun yopildi.`);
        return json({success:true,message:"Komissiya to'landi. Buyurtma yopildi."});
      }
      if(path==="/api/admin/expenses" && method==="GET"){const r=await env.DB.prepare("SELECT * FROM expenses ORDER BY expense_date DESC,id DESC").all();return json({success:true,expenses:r.results||[]});}
      if(path==="/api/admin/expenses" && method==="POST"){
        const d=await body(), title=str(d?.title,200), category=str(d?.category,100), amount=num(d?.amount,-1), date=str(d?.expense_date||new Date().toISOString().slice(0,10),20), notes=str(d?.notes,1000);
        if(!title||amount<0) return json({success:false,error:"Xarajat nomi va to'g'ri summa kerak"},400);
        const r=await env.DB.prepare("INSERT INTO expenses(title,category,amount,expense_date,notes) VALUES(?,?,?,?,?)").bind(title,category,amount,date,notes).run();return json({success:true,id:r.meta?.last_row_id});
      }
      m=path.match(/^\/api\/admin\/expenses\/(\d+)$/);
      if(m && method==="DELETE"){await env.DB.prepare("DELETE FROM expenses WHERE id=?").bind(Number(m[1])).run();return json({success:true});}

      // REVIEWS
      if(path==="/api/admin/reviews" && method==="GET"){const r=await env.DB.prepare("SELECT * FROM reviews ORDER BY id DESC").all();return json({success:true,reviews:r.results||[]});}
      if(path==="/api/admin/reviews" && method==="POST"){
        const d=await body(), name=str(d?.customer_name,150), p=str(d?.phone,40), rating=num(d?.rating,0), comment=str(d?.comment,2000), status=str(d?.status||"Kutilmoqda");
        if(!name||rating<1||rating>5) return json({success:false,error:"Mijoz ismi va 1–5 baho kerak"},400);
        const r=await env.DB.prepare("INSERT INTO reviews(customer_name,phone,rating,comment,status) VALUES(?,?,?,?,?)").bind(name,p,rating,comment,status).run();return json({success:true,id:r.meta?.last_row_id});
      }
      m=path.match(/^\/api\/admin\/reviews\/(\d+)$/);
      if(m && ["PATCH","DELETE"].includes(method)){
        const id=Number(m[1]); if(method==="DELETE"){await env.DB.prepare("DELETE FROM reviews WHERE id=?").bind(id).run();return json({success:true});}
        const d=await body(), status=str(d?.status); if(!["Kutilmoqda","Tasdiqlandi","Rad etildi"].includes(status))return json({success:false,error:"Sharh holati noto'g'ri"},400);
        await env.DB.prepare("UPDATE reviews SET status=? WHERE id=?").bind(status,id).run();return json({success:true});
      }

      // AD CAMPAIGNS
      if(path==="/api/admin/ads" && method==="GET"){const r=await env.DB.prepare("SELECT * FROM ad_campaigns ORDER BY campaign_date DESC,id DESC").all();return json({success:true,campaigns:r.results||[]});}
      if(path==="/api/admin/ads" && method==="POST"){
        const d=await body(), platform=str(d?.platform,50), name=str(d?.campaign_name,200), spend=num(d?.spend,-1), impressions=num(d?.impressions), clicks=num(d?.clicks), leads=num(d?.leads), date=str(d?.campaign_date||new Date().toISOString().slice(0,10),20), notes=str(d?.notes,1000);
        if(!platform||!name||spend<0) return json({success:false,error:"Platforma, kampaniya nomi va xarajat kerak"},400);
        const r=await env.DB.prepare("INSERT INTO ad_campaigns(platform,campaign_name,spend,impressions,clicks,leads,campaign_date,notes) VALUES(?,?,?,?,?,?,?,?)").bind(platform,name,spend,impressions,clicks,leads,date,notes).run();return json({success:true,id:r.meta?.last_row_id});
      }
      m=path.match(/^\/api\/admin\/ads\/(\d+)$/);
      if(m && method==="DELETE"){await env.DB.prepare("DELETE FROM ad_campaigns WHERE id=?").bind(Number(m[1])).run();return json({success:true});}

      // ADMIN WORK GALLERY
      if(path==="/api/admin/gallery" && method==="GET"){const r=await env.DB.prepare("SELECT * FROM work_gallery ORDER BY id DESC").all();return json({success:true,items:r.results||[]});}
      if(path==="/api/admin/gallery" && method==="POST"){
        const d=await body(), title=str(d?.title,200), imageUrl=str(d?.image_url,1000), description=str(d?.description,1000), category=str(d?.category,100);
        if(!title||!/^https:\/\//i.test(imageUrl)) return json({success:false,error:"Nomi va https:// bilan boshlanuvchi rasm havolasi kerak"},400);
        const r=await env.DB.prepare("INSERT INTO work_gallery(title,description,image_url,category) VALUES(?,?,?,?)").bind(title,description,imageUrl,category).run();return json({success:true,id:r.meta?.last_row_id});
      }
      m=path.match(/^\/api\/admin\/gallery\/(\d+)$/);
      if(m && method==="DELETE"){await env.DB.prepare("DELETE FROM work_gallery WHERE id=?").bind(Number(m[1])).run();return json({success:true});}

      // ADMIN SITE CONTENT
      if(path==="/api/admin/site-content" && method==="GET"){const r=await env.DB.prepare("SELECT * FROM site_content ORDER BY content_key").all();return json({success:true,content:r.results||[]});}
      if(path==="/api/admin/site-content" && method==="PATCH"){
        const d=await body(), allowed={about_title:150,about_text:3000,hero_title:180,hero_text:500};
        for(const [key,value] of Object.entries(d||{})){if(!(key in allowed))return json({success:false,error:"Noma'lum kontent kaliti"},400);await env.DB.prepare("INSERT INTO site_content(content_key,content_value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(content_key) DO UPDATE SET content_value=excluded.content_value,updated_at=datetime('now')").bind(key,str(value,allowed[key])).run();}
        return json({success:true});
      }

      // SAFE PUBLIC SETTINGS (NO TOKENS / PASSWORDS)
      if(path==="/api/admin/settings" && method==="GET"){
        const r=await env.DB.prepare("SELECT setting_key,setting_value,updated_at FROM app_settings ORDER BY setting_key").all();return json({success:true,settings:r.results||[]});
      }
      if(path==="/api/admin/settings" && method==="PATCH"){
        const d=await body(); const allowed={public_phone:100,telegram_channel:300,customer_bot_url:300,website_url:300,public_address:300,admin_telegram:100};
        const entries=Object.entries(d||{});
        if(!entries.length) return json({success:false,error:"Sozlama yuborilmadi"},400);
        for(const [key,value] of entries){if(!(key in allowed))return json({success:false,error:"Bu sozlamani o'zgartirishga ruxsat yo'q: "+key},400);await env.DB.prepare(`INSERT INTO app_settings(setting_key,setting_value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=datetime('now')`).bind(key,str(value,allowed[key])).run();}
        return json({success:true,message:"Sozlamalar saqlandi"});
      }

      // API yo'llari topilmasa, HTML fayllariga o'tkazib yubormaymiz.
      if (path.startsWith("/api/")) {
        return json({ success: false, error: "API manzili topilmadi" }, 404);
      }

      // SAYT VA ADMIN HTML FAYLLARI
      if (!env.ASSETS) {
        return new Response("ASSETS binding sozlanmagan. Cloudflare'da ASSETS bindingni tekshiring.", {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      }

      if (method === "GET" && (path === "/admin" || path === "/admin/" || path === "/admin.html")) {
        const assetUrl = new URL(request.url);
        assetUrl.pathname = "/admin.html";
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }

      if (method === "GET" && path === "/") {
        const assetUrl = new URL(request.url);
        assetUrl.pathname = "/index.html";
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("SERVER XATOSI:",error);
      return json({success:false,error:"Serverda xatolik yuz berdi"},500);
    }
  }
};
