'use strict';
/**
 * Шаблонные ответы помощника в чате поддержки. Текст подставляет сервер, а не браузер покупателя:
 * иначе под видом ответа магазина в переписку можно было бы записать что угодно.
 */
const TEXT = {
  ru: {
    delivery: 'Спасибо за вопрос! По Тбилиси и Кутаиси доставка курьером занимает 1–2 часа, в другие регионы — 1–3 рабочих дня. Если нужен нестандартный адрес или точное время — нажмите «Позвать оператора», чтобы подключился живой менеджер.',
    payment: 'Спасибо за вопрос! Оплатить заказ можно курьеру или на месте; онлайн-оплата картой подключается. По нестандартным вопросам оплаты позвоните {phone} или нажмите «Позвать оператора».',
    problem: 'Нам очень жаль, что возникла проблема! Шаблонный помощник не решает спорные ситуации — ваш чат автоматически отмечен как 🔴 Важный и передан живому менеджеру, он ответит быстрее. Телефон: {phone}.',
    general: 'Спасибо за обращение! Это автоматический ответ помощника. Спросите о товарах, ценах, доставке или оплате — или нажмите «Позвать оператора», чтобы поговорить с живым человеком.'
  },
  ka: {
    delivery: 'მადლობა კითხვისთვის! თბილისსა და ქუთაისში კურიერით მიწოდება 1–2 საათია, სხვა რეგიონებში — 1–3 სამუშაო დღე. ცოცხალი ოპერატორისთვის დააჭირეთ „ოპერატორის მოხმობა“.',
    payment: 'მადლობა კითხვისთვის! შეკვეთის გადახდა შეიძლება კურიერთან ან ადგილზე. დეტალებისთვის დაგვირეკეთ: {phone} ან დააჭირეთ „ოპერატორის მოხმობა“.',
    problem: 'ვწუხვართ, რომ პრობლემა წარმოიშვა! ჩატი ავტომატურად მოინიშნა როგორც 🔴 მნიშვნელოვანი და გადაეცა მენეჯერს — მალე გიპასუხებთ. ტელეფონი: {phone}.',
    general: 'მადლობა მოთხოვნისთვის! ეს ასისტენტის ავტომატური პასუხია. მკითხეთ პროდუქტების, ფასების, მიწოდების ან გადახდის შესახებ — ან დააჭირეთ „ოპერატორის მოხმობას“, რომ ცოცხალ ადამიანს ესაუბროთ.'
  },
  en: {
    delivery: 'Thanks for your question! Courier delivery in Tbilisi and Kutaisi takes 1–2 hours, other regions 1–3 business days. Click "Call Operator" if you need a live manager.',
    payment: 'Thanks for your question! You can pay the courier or on the spot. For custom payment questions call {phone} or click "Call Operator".',
    problem: 'We are sorry about the problem! Our template assistant cannot handle disputes — your chat has been marked 🔴 Important and routed to a live manager for faster reply. Phone: {phone}.',
    general: 'Thank you for reaching out! This is an automatic reply from the assistant. Ask about products, prices, delivery or payment — or click "Call Operator" to talk to a live person.'
  }
};

/** getPhone — телефон магазина из настроек */
const makeAutoReply = (getPhone = () => '') => (category, lang) => {
  const texts = TEXT[lang] || TEXT.ka;
  return (texts[category] || texts.general).split('{phone}').join(String(getPhone() || ''));
};

module.exports = { makeAutoReply };
