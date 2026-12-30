'use strict';
/**
 * Шаблонные ответы помощника в чате поддержки. Текст подставляет сервер, а не браузер покупателя:
 * иначе под видом ответа магазина в переписку можно было бы записать что угодно.
 * Цены и сроки доставки, телефон — только из настроек магазина: своих цифр здесь нет.
 */
const { deliveryText } = require('./delivery');

const TEXT = {
  ru: {
    delivery: 'Спасибо за вопрос! {delivery} Если нужен нестандартный адрес или точное время — нажмите «Позвать оператора», чтобы подключился живой менеджер.',
    noDelivery: 'Условия доставки уточнит оператор.', prices: 'Цены доставки по городам указаны на странице «Доставка» и в корзине.',
    payment: 'Спасибо за вопрос! Цены указаны в карточках товаров, а доступные способы оплаты — в корзине при оформлении заказа. По другим вопросам оплаты {call}нажмите «Позвать оператора».',
    problem: 'Нам очень жаль, что возникла проблема! Шаблонный помощник не решает спорные ситуации — ваш чат автоматически отмечен как 🔴 Важный и передан живому менеджеру, он ответит быстрее.{phoneLine}',
    general: 'Спасибо за обращение! Это автоматический ответ помощника. Спросите о товарах, ценах, доставке или оплате — или нажмите «Позвать оператора», чтобы поговорить с живым человеком.',
    call: p => 'позвоните ' + p + ' или ', phoneLine: p => ' Телефон: ' + p + '.'
  },
  ka: {
    delivery: 'მადლობა კითხვისთვის! {delivery} ცოცხალი ოპერატორისთვის დააჭირეთ „ოპერატორის მოხმობა“.',
    noDelivery: 'მიწოდების პირობებს ოპერატორი დაგიზუსტებთ.', prices: 'მიწოდების ფასები ქალაქების მიხედვით მითითებულია „მიწოდების“ გვერდზე და კალათაში.',
    payment: 'მადლობა კითხვისთვის! ფასები მითითებულია პროდუქტების ბარათებში, ხოლო გადახდის ხელმისაწვდომი მეთოდები — კალათაში შეკვეთის გაფორმებისას. სხვა კითხვებისთვის {call}დააჭირეთ „ოპერატორის მოხმობა“.',
    problem: 'ვწუხვართ, რომ პრობლემა წარმოიშვა! ჩატი ავტომატურად მოინიშნა როგორც 🔴 მნიშვნელოვანი და გადაეცა მენეჯერს — მალე გიპასუხებთ.{phoneLine}',
    general: 'მადლობა მოთხოვნისთვის! ეს ასისტენტის ავტომატური პასუხია. მკითხეთ პროდუქტების, ფასების, მიწოდების ან გადახდის შესახებ — ან დააჭირეთ „ოპერატორის მოხმობას“, რომ ცოცხალ ადამიანს ესაუბროთ.',
    call: p => 'დაგვირეკეთ: ' + p + ' ან ', phoneLine: p => ' ტელეფონი: ' + p + '.'
  },
  en: {
    delivery: 'Thanks for your question! {delivery} Click "Call Operator" if you need a live manager.',
    noDelivery: 'The operator will tell you the delivery terms.', prices: 'Delivery prices by city are shown on the Delivery page and in the cart.',
    payment: 'Thanks for your question! Prices are shown on the product cards, and the available payment methods are in the cart at checkout. For other payment questions {call}click "Call Operator".',
    problem: 'We are sorry about the problem! Our template assistant cannot handle disputes — your chat has been marked 🔴 Important and routed to a live manager for faster reply.{phoneLine}',
    general: 'Thank you for reaching out! This is an automatic reply from the assistant. Ask about products, prices, delivery or payment — or click "Call Operator" to talk to a live person.',
    call: p => 'call ' + p + ' or ', phoneLine: p => ' Phone: ' + p + '.'
  }
};
const MAX_PRICES = 450; // длинный список городов в чат не пишем: отправляем на страницу доставки

/** getSettings — настройки магазина (телефон, тексты и тарифы доставки) */
const makeAutoReply = (getSettings = () => ({})) => (category, lang) => {
  const l = TEXT[lang] ? lang : 'ka', t = TEXT[l], s = getSettings() || {};
  const own = o => { const v = o && typeof o === 'object' ? String(o[l] || o.ka || o.en || o.ru || '').replace(/\s+/g, ' ').trim() : ''; return v && !/[.!?…]$/.test(v) ? v + '.' : v; };
  const on = !!(s.delivery && s.delivery.enabled);
  const delivery = () => {
    let price = on ? deliveryText(s.delivery)[l] : own(s.delPrice).slice(0, MAX_PRICES);
    if (on && price.length > MAX_PRICES) price = t.prices;
    // «Другие города» выключены — общие слова о доставке по всей стране противоречили бы тарифам
    const zone = on && !s.delivery.other.enabled ? '' : own(s.delZone) || own(s.bannerDesc);
    if (s.showDelivery === false) return on ? price : t.noDelivery;
    return [price, zone.slice(0, 400)].filter(Boolean).join(' ') || t.noDelivery;
  };
  const phone = String(s.phone || '').trim();
  return (t[category === 'delivery' || category === 'payment' || category === 'problem' ? category : 'general'])
    .replace('{delivery}', () => delivery())
    .replace('{call}', () => (phone ? t.call(phone) : ''))
    .replace('{phoneLine}', () => (phone ? t.phoneLine(phone) : ''));
};

module.exports = { makeAutoReply };
