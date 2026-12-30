'use strict';

// Те же правила, что в index.html (RU / KA / EN)
const KW = {
  problem: ['брак', 'проблем', 'ошибк', 'претензи', 'жалоб', 'не пришл', 'не приш', 'испорчен', 'возврат', 'верните', 'обман', 'мошен', 'деньги', 'списал', 'плохо', 'разбит', 'просроч', 'срочн', 'скандал', 'конфликт', 'ужас', 'аллерг', 'problem', 'issue', 'broken', 'damaged', 'refund', 'complain', 'scam', 'not arrived', 'defect', 'wrong', 'urgent', 'allerg', 'პრობლემ', 'დეფექტ', 'გატეხ', 'თანხა', 'დაბრუნ', 'ჩივილ', 'გაფუჭ', 'სასწრაფ'],
  delivery: ['доставк', 'курьер', 'идёт', 'идет', 'привез', 'срок', 'deliver', 'courier', 'shipping', 'shipment', 'arrive', 'how long', 'მიწოდ', 'კურიერ', 'ჩამოვა'],
  payment: ['оплат', 'карт', 'заплат', 'цена', 'стоит', 'стоимост', 'перевод', 'iban', 'чек', 'pay', 'card', 'price', 'cost', 'invoice', 'გადახდ', 'ბარათ', 'ფას', 'ღირ']
};

// Покупатель зовёт живого человека. Одного слова «человек» мало: «подарок для молодого человека» — вопрос о товаре.
// «Менеджер» и «админ» почти всегда означают сотрудника магазина, кроме вопросов о подарке
const WHO = '(человек|люд(ьми|ей)|сотрудник|консультант)';
const VERB = '(позов|позва|соедин|свяж|связа|подключ|переключ|поговор|говорить|пообщ)';
const STAFF = /менеджер|админ|\bmanagers?\b|მენეჯერ|ადმინ/iu;
const GIFT = /подар|аромат|парфюм|духи|\bgifts?\b|\bpresents?\b|perfume|fragrance|საჩუქ|ვაჩუქ|სუნამო/iu;
const HUMAN = [
  /оператор|\boperators?\b|\bhumans?\b|real person|live (agent|person)|call me|ოპერატორ|(позвони|перезвони)(те)?(?![а-яё])/iu,
  new RegExp('(жив|реальн)[а-яё]*\\s+' + WHO, 'iu'),
  /кто[^.!?]{0,12}\sжив(ой|ые)[^\p{L}]*$/iu,
  new RegExp(VERB + '[^.!?]{0,30}' + WHO, 'iu'),
  new RegExp(WHO + '[а-яё]*[^.!?]{0,12}' + VERB, 'iu'),
  new RegExp('(нужен|нужна|дайте|можно|хочу|хотел[аи]? бы)\\s+' + WHO + 'а?(?![а-яё])', 'iu'),
  new RegExp('^[^\\p{L}]*(где\\s+)?' + WHO + 'а?[^\\p{L}]*$', 'iu'),
  /\b(talk|speak|chat|connect me)\s+(to|with)\s+(an?\s+|the\s+|your\s+)?(real\s+|live\s+)?(person|someone)\b/i,
  /\b(need|want|get)(\s+me)?\s+(a|the)\s+(real\s+|live\s+)?person\b/i,
  /^\W*person\W*$/i,
  /ცოცხალ\S*\s+ადამიან|ადამიანთან|დამაკავშირ|დამიძახ|დაუძახ|დამირეკეთ|დამირეკე(?!\p{L})|ადამიანი\s+(მინდა|მჭირდება)|(მინდა|მჭირდება)\s+ადამიანი(?!\p{L})/u,
  /ადამიანს[^.!?]{0,20}ლაპარაკ|ლაპარაკ[^.!?]{0,20}ადამიან/u,
  /^[^\p{L}]*(ადამიანი|ცოცხალი)[^\p{L}]*$/u
];
const asksHuman = text => { const t = String(text); return HUMAN.some(re => re.test(t)) || (STAFF.test(t) && !GIFT.test(t)); };

function analyzeMessage(text) {
  const l = String(text).toLowerCase();
  const has = arr => arr.some(k => l.includes(k));
  if (asksHuman(text) || has(KW.problem)) return { category: 'problem', priority: 'high' };
  if (has(KW.delivery)) return { category: 'delivery', priority: 'normal' };
  if (has(KW.payment)) return { category: 'payment', priority: 'normal' };
  return { category: 'general', priority: 'normal' };
}

module.exports = { analyzeMessage, asksHuman };
