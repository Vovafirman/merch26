// Cloud data layer for products and page content
// Pure JS (no <script> tags). Requires supabase client (supabase-init.js) and CDN lib in <head>.

const Store = (() => {
  const BUCKET = 'images';
  const PLACEHOLDER = 'placeholder.jpg';

  const toJson = (v) => (v == null ? null : Array.isArray(v) ? v : [v]);

  async function currentUser() {
    const { data: { user } } = await window.supabase.auth.getUser();
    return user || null;
  }

  async function login(email, password) {
    const { error } = await window.supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  }

  async function logout() {
    await window.supabase.auth.signOut();
  }

  async function uploadImages(fileList) {
    const user = await currentUser();
    if (!user) throw new Error('Требуется вход');
    const files = Array.from(fileList || []);
    const urls = [];
    for (const f of files) {
      const path = `${user.id}/${Date.now()}-${(f.name || 'image').replace(/[^\w.\-]+/g,'_')}`;
      const { error } = await window.supabase.storage.from(BUCKET).upload(path, f, { upsert: false, contentType: f.type || 'application/octet-stream' });
      if (error) throw error;
      const { data } = window.supabase.storage.from(BUCKET).getPublicUrl(path);
      urls.push(data.publicUrl);
    }
    return urls;
  }

  async function saveProduct(p) {
    // normalize and prune to avoid schema mismatch; prevent spam inserts
    const allowed = new Set(['id','name','description','price','category','material','season','style','country','washing','composition','care','sizes','colors','images']);
    const base = {};
    for (const k in p) if (allowed.has(k)) base[k] = p[k];
    if (p.id != null && !isNaN(Number(p.id))) base.id = Number(p.id);
    base.images = toJson(base.images) || [PLACEHOLDER];
    base.sizes = toJson(base.sizes);
    base.colors = toJson(base.colors);

    // robust write with column-pruning on unknown-column errors
    async function writeOnce(payload, isUpdate) {
      if (isUpdate) {
        return window.supabase.from('products').update(payload).eq('id', payload.id).select().maybeSingle();
      } else {
        return window.supabase.from('products').insert(payload).select().single();
      }
    }

    async function safeWrite(payload, isUpdate, attempts = 0) {
      const { data, error } = await writeOnce(payload, isUpdate);
      if (!error) return data || payload;
      // Try to detect missing column and remove it
      const msg = String(error.message || error?.hint || '');
      const m = msg.match(/\'([^']+)\'\s+column/i);
      if (m && attempts < 10) {
        const col = m[1];
        const next = { ...payload };
        delete next[col];
        return safeWrite(next, isUpdate, attempts + 1);
      }
      throw error;
    }

    // Use UPSERT to avoid 406 when row doesn't exist yet
    async function upsertOnce(payload){
      return window.supabase.from('products').upsert(payload, { onConflict: 'id' }).select().single();
    }
    async function safeUpsert(payload, attempts=0){
      const { data, error } = await upsertOnce(payload);
      if (!error) return data || payload;
      const msg = String(error.message||error?.hint||'');
      const m = msg.match(/\'([^']+)\'\s+column/i);
      if (m && attempts < 10){
        const col = m[1];
        const next = { ...payload }; delete next[col];
        return safeUpsert(next, attempts+1);
      }
      // Do not remove id automatically to avoid дубликаты пачками
      throw error;
    }

    const result = await safeUpsert(base);
    return result?.id || base.id;
  }

  async function listProducts() {
    const { data, error } = await window.supabase.from('products').select('*').order('id');
    if (error) throw error;
    return data || [];
  }

  async function getProduct(id) {
    const { data, error } = await window.supabase.from('products').select('*').eq('id', id).single();
    if (error) throw error;
    return data;
  }

  function subscribeProducts(onChange) {
    const ch = window.supabase
      .channel('products-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, onChange)
      .subscribe();
    return () => window.supabase.removeChannel(ch);
  }

  // Page content (banners, transitions, about/main blocks)
  async function loadContent(key) {
    try {
      const { data, error } = await window.supabase
        .from('page_content')
        .select('key,data,updated_at')
        .eq('key', key)
        .maybeSingle();
      if (error) throw error;
      return data ? data.data : null;
    } catch (e) {
      console.warn('page_content read fail', e.message);
      return null;
    }
  }

  async function saveContent(key, dataJson) {
    const { error } = await window.supabase.from('page_content')
      .upsert({ key, data: dataJson, updated_at: new Date().toISOString() });
    if (error) throw error;
  }

  function subscribeContent(onChange) {
    const ch = window.supabase
      .channel('content-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'page_content' }, onChange)
      .subscribe();
    return () => window.supabase.removeChannel(ch);
  }

  // Orders / Appeals / Events (for online admin)
  async function listOrders() {
    // Try common ordering columns in sequence
    let resp = await window.supabase.from('orders').select('*').order('created_at', { ascending: false });
    if (resp.error) {
      resp = await window.supabase.from('orders').select('*').order('id', { ascending: false });
      if (resp.error) {
        // final fallback without order
        resp = await window.supabase.from('orders').select('*');
      }
    }
    if (resp.error) throw resp.error;
    const rows = resp.data || [];
    // normalize: UI expects 'date'
    return rows.map(r => ({ ...r, date: r.date || r.created_at || null }));
  }

  async function listAppeals() {
    // Prefer created_at if есть, иначе fallback на timestamp
    let data, error;
    let resp = await window.supabase.from('contact_forms').select('*').order('created_at', { ascending: false });
    data = resp.data; error = resp.error;
    if (error) {
      // fallback: старые схемы
      const r2 = await window.supabase.from('contact_forms').select('*').order('timestamp', { ascending: false });
      if (r2.error) throw r2.error;
      data = r2.data;
    }
    return data || [];
  }

  async function logEvent(eventType, page, meta) {
    return window.supabase.from('events').insert({ event_type: eventType, page, meta: meta || {} });
  }

  // Orders CRUD
  async function createOrder(orderUi){
    // map UI payload → DB columns (snake_case). Не пишем поле date — полагаемся на created_at
    const base = {
      order_number: orderUi.orderNumber,
      user_email: orderUi.userEmail,
      user_id: orderUi.userId,
      user_profile: orderUi.userProfile || {},
      items: orderUi.items || [],
      subtotal: orderUi.subtotal || 0,
      shipping: orderUi.shipping || 0,
      discount: orderUi.discount || 0,
      total: orderUi.total || 0,
      status: orderUi.status || 'В сборке',
      promo_code: orderUi.promoCode || null,
      tracking_number: orderUi.trackingNumber || null,
      tracking_link: orderUi.trackingLink || null,
      tracking_confirmed: orderUi.trackingConfirmed || false
    };
    async function safeInsert(payload, attempts = 0){
      const { data, error } = await window.supabase.from('orders').insert(payload).select().single();
      if (!error) return data || payload;
      // Если схема отличается — аккуратно удаляем неизвестную колонку и пробуем снова
      const msg = String(error.message || error?.hint || '');
      const m = msg.match(/column\s+\"?(\w+)\"?|\'([^']+)\'\s+column/i);
      const offending = (m && (m[1] || m[2])) ? (m[1] || m[2]) : null;
      if (offending && offending in payload && attempts < 10){
        const next = { ...payload }; delete next[offending];
        return safeInsert(next, attempts + 1);
      }
      throw error;
    }
    return await safeInsert(base);
  }
  async function updateOrder(orderId, patch){
    const row = {};
    if ('status' in patch) row.status = patch.status;
    if ('trackingNumber' in patch) row.tracking_number = patch.trackingNumber;
    if ('trackingLink' in patch) row.tracking_link = patch.trackingLink;
    if ('trackingConfirmed' in patch) row.tracking_confirmed = patch.trackingConfirmed;
    const { data, error } = await window.supabase.from('orders').update(row).eq('id', orderId).select().maybeSingle();
    if (error) throw error;
    return data;
  }

  // Appeals create
  async function createAppeal(appealUi){
    // Пытаемся вставить максимально полный набор колонок
    const base = {
      name: appealUi.name,
      surname: appealUi.surname,
      email: appealUi.email,
      topic: appealUi.topic,
      message: appealUi.message
    };
    const variants = [
      { ...base, status: appealUi.status || 'new' },
      { ...base } // минимальный набор, если нет status в схеме
    ];
    let lastError = null;
    for (const payload of variants){
      const r = await window.supabase.from('contact_forms').insert(payload).select().maybeSingle();
      if (!r.error) return r.data || payload;
      lastError = r.error;
    }
    throw lastError;
  }

  // Promo codes
  function mapPromoDbToUi(r){
    return {
      id: r.id,
      code: r.code,
      type: r.type,
      value: r.value,
      startDate: r.start_date || r.startDate,
      endDate: r.end_date || r.endDate,
      usageCount: r.usage_count ?? r.usageCount ?? 0,
      createdAt: r.created_at || r.createdAt
    };
  }
  function mapPromoUiToDb(u){
    return {
      id: u.id || undefined,
      code: u.code,
      // унифицируем тип значения с БД: 'percentage' | 'fixed'
      type: (u.type === 'percent' ? 'percentage' : u.type),
      value: u.value,
      start_date: u.startDate,
      end_date: u.endDate,
      usage_count: u.usageCount ?? 0,
      created_at: u.createdAt || new Date().toISOString()
    };
  }
  async function listPromocodes(){
    const { data, error } = await window.supabase.from('promo_codes').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data||[]).map(mapPromoDbToUi);
  }
  async function savePromocode(ui){
    const row = mapPromoUiToDb(ui);
    if (ui.id) {
      const upd = await window.supabase.from('promo_codes').update({
        code: row.code,
        type: row.type,
        value: row.value,
        start_date: row.start_date,
        end_date: row.end_date,
        usage_count: row.usage_count,
        created_at: row.created_at
      }).eq('id', ui.id).select().maybeSingle();
      if (!upd.error && (upd.data || upd.count === 1)) {
        return mapPromoDbToUi(upd.data || { ...row, id: ui.id });
      }
      // если строки нет — продолжим как с новой записью
    }
    // 1) Пытаемся вставить БЕЗ id (если в таблице id генерируется триггером/identity)
    const baseInsert = {
      code: row.code,
      type: row.type,
      value: row.value,
      start_date: row.start_date,
      end_date: row.end_date,
      usage_count: row.usage_count,
      created_at: row.created_at
    };
    let ins = await window.supabase.from('promo_codes').insert(baseInsert).select().single();
    if (!ins.error) return mapPromoDbToUi(ins.data);
    // 2) Если таблица требует ЯВНЫЙ id, пробуем сгенерировать/взять из code
    const msg = String(ins.error.message || ins.error?.hint || '');
    const needId = /null value in column \"id\"|violates not-null constraint|column \"id\"|id.*required/i.test(msg);
    if (needId) {
      const generatedId = ui.id || row.id || row.code || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
      const ins2 = await window.supabase.from('promo_codes').insert({ id: generatedId, ...baseInsert }).select().single();
      if (!ins2.error) return mapPromoDbToUi(ins2.data);
      throw ins2.error;
    }
    throw ins.error;
  }
  async function deletePromocode(id){
    const { error } = await window.supabase.from('promo_codes').delete().eq('id', id);
    if (error) throw error;
  }

  // Discounts
  function mapDiscountDbToUi(r){
    return {
      id: r.id,
      productId: String(r.product_id ?? r.productId ?? ''),
      type: r.type,
      value: r.value,
      startDate: r.start_date || r.startDate,
      endDate: r.end_date || r.endDate,
      createdAt: r.created_at || r.createdAt
    };
  }
  function mapDiscountUiToDb(u){
    return {
      // если id пустой, оставим undefined, чтобы СУБД могла сгенерировать
      id: u.id || undefined,
      product_id: u.productId,
      type: u.type,
      value: u.value,
      start_date: u.startDate,
      end_date: u.endDate,
      created_at: u.createdAt || new Date().toISOString()
    };
  }
  async function listDiscounts(){
    const { data, error } = await window.supabase.from('discounts').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data||[]).map(mapDiscountDbToUi);
  }
  async function saveDiscount(ui){
    const row = mapDiscountUiToDb(ui);
    if (ui.id) {
      // Пытаемся обновить по id
      const upd = await window.supabase.from('discounts').update({
        product_id: row.product_id,
        type: row.type,
        value: row.value,
        start_date: row.start_date,
        end_date: row.end_date,
        created_at: row.created_at
      }).eq('id', ui.id).select().maybeSingle();
      if (!upd.error && (upd.data || upd.count === 1)) {
        return mapDiscountDbToUi(upd.data || { ...row, id: ui.id });
      }
      // Если обновить не удалось (нет строки) — вставляем без id (пусть БД сгенерирует)
    }
    const ins = await window.supabase.from('discounts').insert({
      product_id: row.product_id,
      type: row.type,
      value: row.value,
      start_date: row.start_date,
      end_date: row.end_date,
      created_at: row.created_at
    }).select().single();
    if (ins.error) throw ins.error;
    return mapDiscountDbToUi(ins.data);
  }
  async function deleteDiscount(id){
    const { error } = await window.supabase.from('discounts').delete().eq('id', id);
    if (error) throw error;
  }

  // Profile functions
  async function getProfile(userId) {
    const { data, error } = await window.supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async function updateProfile(userId, profileData) {
    const { data, error } = await window.supabase.from('profiles').update(profileData).eq('id', userId).select().single();
    if (error) throw error;
    return data;
  }

  async function createProfile(userId, profileData) {
    const { data, error } = await window.supabase.from('profiles').insert({ id: userId, ...profileData }).select().single();
    if (error) throw error;
    return data;
  }

  return { currentUser, login, logout, uploadImages, saveProduct, listProducts, getProduct, subscribeProducts, loadContent, saveContent, subscribeContent, listOrders, listAppeals, logEvent, listPromocodes, savePromocode, deletePromocode, listDiscounts, saveDiscount, deleteDiscount, createOrder, updateOrder, createAppeal, getProfile, updateProfile, createProfile, PLACEHOLDER };
})();

window.Store = Store;


