(function () {
  'use strict';

  function normalizeNumberInput(value) {
    if (value === null || value === undefined) return NaN;
    var text = String(value).trim();
    var arabicDigits = '٠١٢٣٤٥٦٧٨٩';
    var easternDigits = '۰۱۲۳۴۵۶۷۸۹';
    text = text.replace(/[٠-٩]/g, function (d) { return String(arabicDigits.indexOf(d)); });
    text = text.replace(/[۰-۹]/g, function (d) { return String(easternDigits.indexOf(d)); });
    text = text.replace(/[٪%]/g, '').replace(/\s+/g, '');
    text = text.replace(/٫/g, '.').replace(/٬/g, '');
    if (text.indexOf(',') !== -1 || text.indexOf('،') !== -1) {
      var commaText = text.replace(/،/g, ',');
      if (commaText.indexOf('.') !== -1 || /^-?\d{1,3}(,\d{3})+$/.test(commaText)) {
        text = commaText.replace(/,/g, '');
      } else {
        text = commaText.replace(',', '.');
      }
    }
    if (text === '' || text === '-' || text === '.' || text === '-.') return NaN;
    return Number(text);
  }

  function roundMoney(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  function formatNumber(value) {
    var n = roundMoney(value);
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatPercent(value) {
    return formatNumber(value) + '%';
  }

  function assertFinite(value, message) {
    if (!Number.isFinite(value)) throw new Error(message || 'أدخل رقمًا صحيحًا.');
  }

  function vatAdd(amount, ratePercent) {
    assertFinite(amount, 'أدخل مبلغًا صحيحًا.');
    assertFinite(ratePercent, 'أدخل نسبة ضريبة صحيحة.');
    if (amount < 0 || ratePercent < 0) throw new Error('لا يمكن أن تكون القيم سالبة.');
    var tax = roundMoney(amount * ratePercent / 100);
    return { net: roundMoney(amount), tax: tax, gross: roundMoney(amount + tax) };
  }

  function vatExtract(gross, ratePercent) {
    assertFinite(gross, 'أدخل مبلغًا صحيحًا.');
    assertFinite(ratePercent, 'أدخل نسبة ضريبة صحيحة.');
    if (gross < 0 || ratePercent < 0) throw new Error('لا يمكن أن تكون القيم سالبة.');
    var net = roundMoney(gross / (1 + ratePercent / 100));
    return { net: net, tax: roundMoney(gross - net), gross: roundMoney(gross) };
  }

  function profitFromCostPrice(cost, price) {
    assertFinite(cost, 'أدخل التكلفة.');
    assertFinite(price, 'أدخل سعر البيع.');
    if (cost <= 0) throw new Error('يجب أن تكون التكلفة أكبر من صفر.');
    if (price < 0) throw new Error('لا يمكن أن يكون سعر البيع سالبًا.');
    var profit = roundMoney(price - cost);
    return {
      profit: profit,
      marginPercent: price > 0 ? roundMoney(profit / price * 100) : null,
      markupPercent: roundMoney(profit / cost * 100)
    };
  }

  function priceFromMargin(cost, marginPercent) {
    assertFinite(cost, 'أدخل التكلفة.');
    assertFinite(marginPercent, 'أدخل هامش الربح.');
    if (cost <= 0) throw new Error('يجب أن تكون التكلفة أكبر من صفر.');
    if (marginPercent >= 100) throw new Error('هامش الربح يجب أن يكون أقل من 100%.');
    var price = roundMoney(cost / (1 - marginPercent / 100));
    return { price: price, profit: roundMoney(price - cost) };
  }

  function priceFromMarkup(cost, markupPercent) {
    assertFinite(cost, 'أدخل التكلفة.');
    assertFinite(markupPercent, 'أدخل نسبة الزيادة.');
    if (cost <= 0) throw new Error('يجب أن تكون التكلفة أكبر من صفر.');
    if (markupPercent <= -100) throw new Error('نسبة الزيادة يجب أن تكون أكبر من ‎-100% حتى يكون السعر موجبًا.');
    var price = roundMoney(cost * (1 + markupPercent / 100));
    return { price: price, profit: roundMoney(price - cost) };
  }

  function discountCalc(price, percent) {
    assertFinite(price, 'أدخل السعر الأصلي.');
    assertFinite(percent, 'أدخل نسبة الخصم.');
    if (price < 0 || percent < 0 || percent > 100) throw new Error('تحقق من السعر ونسبة الخصم.');
    var discount = roundMoney(price * percent / 100);
    return { discount: discount, finalPrice: roundMoney(price - discount) };
  }

  function originalFromDiscount(finalPrice, percent) {
    assertFinite(finalPrice, 'أدخل السعر بعد الخصم.');
    assertFinite(percent, 'أدخل نسبة الخصم.');
    if (finalPrice < 0 || percent < 0 || percent >= 100) throw new Error('نسبة الخصم يجب أن تكون أقل من 100% في الحساب العكسي.');
    var original = roundMoney(finalPrice / (1 - percent / 100));
    return { originalPrice: original, discount: roundMoney(original - finalPrice) };
  }

  function loanCalc(principal, annualRatePercent, months) {
    assertFinite(principal, 'أدخل مبلغ التمويل.');
    assertFinite(annualRatePercent, 'أدخل نسبة الفائدة السنوية.');
    assertFinite(months, 'أدخل عدد الأشهر.');
    if (principal <= 0) throw new Error('يجب أن يكون مبلغ التمويل أكبر من صفر.');
    if (annualRatePercent < 0) throw new Error('لا يمكن أن تكون الفائدة سالبة.');
    if (!Number.isInteger(months) || months <= 0) throw new Error('عدد الأشهر يجب أن يكون عددًا صحيحًا أكبر من صفر.');
    var monthlyRate = annualRatePercent / 100 / 12;
    var payment;
    if (monthlyRate === 0) {
      payment = principal / months;
    } else {
      payment = principal * monthlyRate / (1 - Math.pow(1 + monthlyRate, -months));
    }
    payment = roundMoney(payment);
    var totalPaid = roundMoney(payment * months);
    return {
      monthlyPayment: payment,
      totalPaid: totalPaid,
      totalInterest: roundMoney(totalPaid - principal),
      monthlyRatePercent: roundMoney(monthlyRate * 100)
    };
  }

  function productProfitCalc(input) {
    var price = input.price;
    var productCost = input.productCost;
    var packaging = input.packaging || 0;
    var shippingCost = input.shippingCost || 0;
    var shippingCharged = input.shippingCharged || 0;
    var gatewayPercent = input.gatewayPercent || 0;
    var gatewayFixed = input.gatewayFixed || 0;
    var marketplacePercent = input.marketplacePercent || 0;
    var adCostPerOrder = input.adCostPerOrder || 0;
    var returnRatePercent = input.returnRatePercent || 0;
    var returnShippingCost = input.returnShippingCost || 0;
    [price, productCost, packaging, shippingCost, shippingCharged, gatewayPercent, gatewayFixed, marketplacePercent, adCostPerOrder, returnRatePercent, returnShippingCost].forEach(function (v) { assertFinite(v, 'تحقق من مدخلات التسعير.'); });
    if (price <= 0 || productCost < 0) throw new Error('يجب أن يكون سعر البيع أكبر من صفر والتكلفة غير سالبة.');
    if ([packaging, shippingCost, shippingCharged, gatewayPercent, gatewayFixed, marketplacePercent, adCostPerOrder, returnShippingCost].some(function (v) { return v < 0; })) throw new Error('لا يمكن أن تكون التكاليف أو النسب سالبة.');
    if (returnRatePercent < 0 || returnRatePercent > 100) throw new Error('نسبة المرتجعات يجب أن تكون بين 0 و100%.');
    var revenueDelivered = roundMoney(price + shippingCharged);
    var gatewayFee = roundMoney(revenueDelivered * gatewayPercent / 100 + gatewayFixed);
    var marketplaceFee = roundMoney(price * marketplacePercent / 100);
    var costsBeforeAds = roundMoney(productCost + packaging + shippingCost + gatewayFee + marketplaceFee);
    var contributionBeforeAds = roundMoney(revenueDelivered - costsBeforeAds);
    var profitDelivered = roundMoney(contributionBeforeAds - adCostPerOrder);
    var returnRate = returnRatePercent / 100;
    var returnLoss = roundMoney(shippingCost + returnShippingCost + packaging + adCostPerOrder);
    var expectedProfitPerOrder = roundMoney((1 - returnRate) * profitDelivered - returnRate * returnLoss);
    var warnings = [];
    if (contributionBeforeAds <= 0) warnings.push('المنتج لا يغطي تكاليفه قبل الإعلان؛ لا يوجد ROAS تعادل صالح بهذه التكاليف.');
    if (returnRatePercent >= 100) warnings.push('نسبة المرتجعات 100% تعني أنه لا توجد طلبات مسلمة متوقعة؛ الربح المتوقع يساوي خسارة المرتجع، ولا يوجد تعادل إعلاني.');
    var canBreakEven = contributionBeforeAds > 0 && returnRatePercent < 100;
    return {
      revenueDelivered: revenueDelivered,
      gatewayFee: gatewayFee,
      marketplaceFee: marketplaceFee,
      contributionBeforeAds: contributionBeforeAds,
      profitDelivered: profitDelivered,
      netMarginPercent: roundMoney(profitDelivered / revenueDelivered * 100),
      expectedProfitPerOrder: expectedProfitPerOrder,
      breakEvenCpa: canBreakEven ? contributionBeforeAds : null,
      breakEvenRoas: canBreakEven ? roundMoney(revenueDelivered / contributionBeforeAds) : null,
      warnings: warnings
    };
  }

  function paymentFeesCalc(amount, gatewayPercent, gatewayFixed, months, annualRatePercent) {
    assertFinite(amount, 'أدخل المبلغ.');
    assertFinite(gatewayPercent, 'أدخل نسبة عمولة بوابة الدفع من مزودك.');
    assertFinite(gatewayFixed, 'أدخل الرسوم الثابتة إن وجدت.');
    if (amount <= 0 || gatewayPercent < 0 || gatewayFixed < 0) throw new Error('تحقق من المبلغ والعمولات.');
    var gatewayFee = roundMoney(amount * gatewayPercent / 100 + gatewayFixed);
    var result = {
      gatewayFee: gatewayFee,
      netReceived: roundMoney(amount - gatewayFee),
      monthlyPayment: null,
      totalInstallments: null,
      installmentCost: null
    };
    if (months && months > 0) {
      var loan = loanCalc(amount, annualRatePercent || 0, months);
      result.monthlyPayment = loan.monthlyPayment;
      result.totalInstallments = loan.totalPaid;
      result.installmentCost = loan.totalInterest;
    }
    return result;
  }

  function freelancePricingCalc(input) {
    var desiredMonthlyIncome = input.desiredMonthlyIncome;
    var monthlyExpenses = input.monthlyExpenses || 0;
    var billableHoursPerWeek = input.billableHoursPerWeek;
    var weeksPerMonth = input.weeksPerMonth || 4.33;
    var reservePercent = input.reservePercent || 0;
    var projectHours = input.projectHours || 0;
    var projectExpenses = input.projectExpenses || 0;
    [desiredMonthlyIncome, monthlyExpenses, billableHoursPerWeek, weeksPerMonth, reservePercent, projectHours, projectExpenses].forEach(function (v) { assertFinite(v, 'تحقق من مدخلات تسعير الخدمة.'); });
    if (desiredMonthlyIncome < 0 || monthlyExpenses < 0 || projectHours < 0 || projectExpenses < 0) throw new Error('لا يمكن أن تكون القيم سالبة.');
    if (billableHoursPerWeek <= 0 || weeksPerMonth <= 0) throw new Error('ساعات العمل القابلة للفوترة يجب أن تكون أكبر من صفر.');
    if (reservePercent < 0 || reservePercent >= 100) throw new Error('نسبة الاحتياطي أو الضريبة يجب أن تكون أقل من 100%.');
    var billableHoursMonth = billableHoursPerWeek * weeksPerMonth;
    var grossNeeded = (desiredMonthlyIncome + monthlyExpenses) / (1 - reservePercent / 100);
    var hourlyRate = roundMoney(grossNeeded / billableHoursMonth);
    return {
      billableHoursMonth: roundMoney(billableHoursMonth),
      hourlyRate: hourlyRate,
      dayRate: roundMoney(hourlyRate * 8),
      projectPrice: roundMoney(projectHours * hourlyRate + projectExpenses)
    };
  }

  var ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
  var ONES_FEMININE = ['', 'واحدة', 'اثنتان', 'ثلاث', 'أربع', 'خمس', 'ست', 'سبع', 'ثماني', 'تسع', 'عشر', 'إحدى عشرة', 'اثنتا عشرة', 'ثلاث عشرة', 'أربع عشرة', 'خمس عشرة', 'ست عشرة', 'سبع عشرة', 'ثماني عشرة', 'تسع عشرة'];
  var TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
  var HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];

  function wordsUnder100(n, feminine) {
    var onesWords = feminine ? ONES_FEMININE : ONES;
    if (n < 20) return onesWords[n];
    var ones = n % 10;
    var tens = Math.floor(n / 10);
    if (ones === 0) return TENS[tens];
    return onesWords[ones] + ' و' + TENS[tens];
  }

  function wordsUnder1000(n) {
    var parts = [];
    var hundreds = Math.floor(n / 100);
    var rest = n % 100;
    if (hundreds) parts.push(HUNDREDS[hundreds]);
    if (rest) parts.push(wordsUnder100(rest));
    return parts.join(' و');
  }

  function scaleWords(group, scaleIndex) {
    if (scaleIndex === 0) return wordsUnder1000(group);
    var scales = [
      null,
      { one: 'ألف', two: 'ألفان', few: 'آلاف', many: 'ألفًا' },
      { one: 'مليون', two: 'مليونان', few: 'ملايين', many: 'مليونًا' },
      { one: 'مليار', two: 'ملياران', few: 'مليارات', many: 'مليارًا' }
    ];
    var s = scales[scaleIndex];
    if (group === 1) return s.one;
    if (group === 2) return s.two;
    var lastTwo = group % 100;
    if (lastTwo >= 3 && lastTwo <= 10) return wordsUnder1000(group) + ' ' + s.few;
    if (lastTwo >= 11 && lastTwo <= 99) return wordsUnder1000(group) + ' ' + s.many;
    return wordsUnder1000(group) + ' ' + s.one;
  }

  function numberToArabicWords(n) {
    if (!Number.isInteger(n) || n < 0 || n > 999999999999) throw new Error('المبلغ خارج النطاق المدعوم.');
    if (n === 0) return 'صفر';
    var groups = [];
    var scale = 0;
    var remaining = n;
    while (remaining > 0) {
      var group = remaining % 1000;
      if (group) groups.unshift(scaleWords(group, scale));
      remaining = Math.floor(remaining / 1000);
      scale += 1;
    }
    return groups.join(' و');
  }

  function currencyPhrase(value, forms) {
    if (value === 0) return '';
    if (value === 1) return forms.one;
    if (value === 2) return forms.two;
    var lastTwo = value % 100;
    var unit = lastTwo >= 3 && lastTwo <= 10 ? forms.few : lastTwo >= 11 && lastTwo <= 99 ? forms.many : forms.base;
    var words = forms.feminine && value < 100 ? wordsUnder100(value, true) : numberToArabicWords(value);
    var phrase = words + ' ' + unit;
    phrase = phrase.replace(/مائتان (ألف|مليون|مليار)/g, 'مائتا $1');
    phrase = phrase.replace(/(مائتان|ألفان|مليونان|ملياران) (ريال|جنيه)$/, function (match, dual, noun) {
      return dual.replace(/ان$/, 'ا') + ' ' + noun;
    });
    return phrase;
  }

  function amountToWords(amount, currencyCode) {
    assertFinite(amount, 'أدخل مبلغًا صحيحًا.');
    if (amount < 0) throw new Error('لا يدعم المحول المبالغ السالبة.');
    var currencies = {
      SAR: {
        main: { one: 'ريال واحد', two: 'ريالان', few: 'ريالات', many: 'ريالًا', base: 'ريال' },
        sub: { one: 'هللة واحدة', two: 'هللتان', few: 'هللات', many: 'هللة', base: 'هللة', feminine: true }
      },
      EGP: {
        main: { one: 'جنيه واحد', two: 'جنيهان', few: 'جنيهات', many: 'جنيهًا', base: 'جنيه' },
        sub: { one: 'قرش واحد', two: 'قرشان', few: 'قروش', many: 'قرشًا', base: 'قرش' }
      }
    };
    var currency = currencies[currencyCode] || currencies.SAR;
    var cents = Math.round(amount * 100);
    var integer = Math.floor(cents / 100);
    var fraction = cents % 100;
    var parts = [];
    var mainPhrase = currencyPhrase(integer, currency.main);
    var subPhrase = currencyPhrase(fraction, currency.sub);
    if (mainPhrase) parts.push(mainPhrase);
    if (subPhrase) parts.push(subPhrase);
    if (!parts.length) parts.push('صفر ' + currency.main.base);
    return parts.join(' و') + ' فقط لا غير';
  }

  var Calc = {
    normalizeNumberInput: normalizeNumberInput,
    roundMoney: roundMoney,
    formatNumber: formatNumber,
    formatPercent: formatPercent,
    vatAdd: vatAdd,
    vatExtract: vatExtract,
    profitFromCostPrice: profitFromCostPrice,
    priceFromMargin: priceFromMargin,
    priceFromMarkup: priceFromMarkup,
    discountCalc: discountCalc,
    originalFromDiscount: originalFromDiscount,
    loanCalc: loanCalc,
    productProfitCalc: productProfitCalc,
    paymentFeesCalc: paymentFeesCalc,
    freelancePricingCalc: freelancePricingCalc,
    numberToArabicWords: numberToArabicWords,
    amountToWords: amountToWords
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Calc;
  if (typeof document === 'undefined') return;

  function fieldValue(form, name) {
    var field = form.elements[name];
    return field ? normalizeNumberInput(field.value) : NaN;
  }

  function fieldText(form, name) {
    var field = form.elements[name];
    return field ? field.value : '';
  }

  function setResult(form, rows) {
    var box = form.querySelector('[data-result]');
    var error = form.querySelector('[data-error]');
    if (error) error.hidden = true;
    if (!box) return;
    var html = '<dl>' + rows.map(function (row) {
      return '<div><dt>' + row.label + '</dt><dd>' + row.value + '</dd></div>';
    }).join('') + '</dl>';
    box.innerHTML = html;
    box.hidden = false;
    form.dataset.resultText = rows.map(function (row) { return row.label + ': ' + row.value; }).join('\n');
    if (box.scrollIntoView) box.scrollIntoView({ block: 'nearest' });
  }

  function setError(form, message) {
    var box = form.querySelector('[data-result]');
    var error = form.querySelector('[data-error]');
    if (box) box.hidden = true;
    if (error) {
      error.textContent = message;
      error.hidden = false;
    }
  }

  function money(value, currency) {
    return formatNumber(value) + (currency ? ' ' + currency : '');
  }

  var handlers = {
    'saudi-vat': function (form) {
      var amount = fieldValue(form, 'amount');
      var rate = fieldValue(form, 'rate');
      var mode = fieldText(form, 'mode');
      var r = mode === 'extract' ? vatExtract(amount, rate) : vatAdd(amount, rate);
      setResult(form, [
        { label: 'المبلغ قبل الضريبة', value: money(r.net, 'ريال') },
        { label: 'قيمة الضريبة', value: money(r.tax, 'ريال') },
        { label: 'المبلغ شامل الضريبة', value: money(r.gross, 'ريال') }
      ]);
    },
    'egypt-vat': function (form) {
      var amount = fieldValue(form, 'amount');
      var rate = fieldValue(form, 'rate');
      var mode = fieldText(form, 'mode');
      var r = mode === 'extract' ? vatExtract(amount, rate) : vatAdd(amount, rate);
      setResult(form, [
        { label: 'المبلغ قبل الضريبة', value: money(r.net, 'جنيه') },
        { label: 'قيمة الضريبة', value: money(r.tax, 'جنيه') },
        { label: 'المبلغ شامل الضريبة', value: money(r.gross, 'جنيه') }
      ]);
    },
    profit: function (form) {
      var r = profitFromCostPrice(fieldValue(form, 'cost'), fieldValue(form, 'price'));
      setResult(form, [
        { label: 'الربح', value: money(r.profit) },
        { label: 'هامش الربح من سعر البيع', value: r.marginPercent === null ? 'غير معرّف عند سعر بيع صفر' : formatPercent(r.marginPercent) },
        { label: 'نسبة الزيادة على التكلفة', value: formatPercent(r.markupPercent) }
      ]);
    },
    'profit-target': function (form) {
      var cost = fieldValue(form, 'cost');
      var percent = fieldValue(form, 'percent');
      var type = fieldText(form, 'type');
      var r = type === 'markup' ? priceFromMarkup(cost, percent) : priceFromMargin(cost, percent);
      setResult(form, [
        { label: 'سعر البيع المقترح', value: money(r.price) },
        { label: 'الربح المتوقع', value: money(r.profit) }
      ]);
    },
    discount: function (form) {
      var amount = fieldValue(form, 'amount');
      var percent = fieldValue(form, 'percent');
      var mode = fieldText(form, 'mode');
      if (mode === 'original') {
        var rev = originalFromDiscount(amount, percent);
        setResult(form, [
          { label: 'السعر الأصلي', value: money(rev.originalPrice) },
          { label: 'قيمة الخصم', value: money(rev.discount) },
          { label: 'السعر بعد الخصم', value: money(amount) }
        ]);
      } else {
        var r = discountCalc(amount, percent);
        setResult(form, [
          { label: 'قيمة الخصم', value: money(r.discount) },
          { label: 'السعر بعد الخصم', value: money(r.finalPrice) }
        ]);
      }
    },
    loan: function (form) {
      var r = loanCalc(fieldValue(form, 'principal'), fieldValue(form, 'rate'), fieldValue(form, 'months'));
      setResult(form, [
        { label: 'القسط الشهري', value: money(r.monthlyPayment) },
        { label: 'إجمالي الفائدة', value: money(r.totalInterest) },
        { label: 'إجمالي المدفوع', value: money(r.totalPaid) },
        { label: 'الفائدة الشهرية التقريبية', value: formatPercent(r.monthlyRatePercent) }
      ]);
    },
    'product-profit': function (form) {
      var r = productProfitCalc({
        price: fieldValue(form, 'price'),
        productCost: fieldValue(form, 'productCost'),
        packaging: fieldValue(form, 'packaging'),
        shippingCost: fieldValue(form, 'shippingCost'),
        shippingCharged: fieldValue(form, 'shippingCharged'),
        gatewayPercent: fieldValue(form, 'gatewayPercent'),
        gatewayFixed: fieldValue(form, 'gatewayFixed'),
        marketplacePercent: fieldValue(form, 'marketplacePercent'),
        adCostPerOrder: fieldValue(form, 'adCostPerOrder'),
        returnRatePercent: fieldValue(form, 'returnRatePercent'),
        returnShippingCost: fieldValue(form, 'returnShippingCost')
      });
      var rows = [
        { label: 'إيراد الطلب المسلم', value: money(r.revenueDelivered) },
        { label: 'صافي ربح الطلب المسلم', value: money(r.profitDelivered) },
        { label: 'هامش صافي الربح', value: formatPercent(r.netMarginPercent) },
        { label: 'الربح المتوقع لكل طلب موضوع', value: money(r.expectedProfitPerOrder) },
        { label: 'أقصى تكلفة إعلان للتعادل', value: r.breakEvenCpa === null ? 'لا يوجد تعادل إعلاني صالح' : money(r.breakEvenCpa) },
        { label: 'ROAS التعادل', value: r.breakEvenRoas === null ? 'لا يوجد تعادل بهذه التكاليف' : formatNumber(r.breakEvenRoas) }
      ];
      r.warnings.forEach(function (warning) { rows.push({ label: 'تنبيه', value: warning }); });
      setResult(form, rows);
    },
    'payment-fees': function (form) {
      var r = paymentFeesCalc(fieldValue(form, 'amount'), fieldValue(form, 'gatewayPercent'), fieldValue(form, 'gatewayFixed'), fieldValue(form, 'months'), fieldValue(form, 'annualRate'));
      var rows = [
        { label: 'عمولة بوابة الدفع', value: money(r.gatewayFee) },
        { label: 'الصافي المستلم قبل أي رسوم أخرى', value: money(r.netReceived) }
      ];
      if (r.monthlyPayment !== null) {
        rows.push({ label: 'القسط الشهري للعميل', value: money(r.monthlyPayment) });
        rows.push({ label: 'إجمالي أقساط العميل', value: money(r.totalInstallments) });
        rows.push({ label: 'تكلفة التقسيط التقديرية', value: money(r.installmentCost) });
      }
      setResult(form, rows);
    },
    'freelance-pricing': function (form) {
      var r = freelancePricingCalc({
        desiredMonthlyIncome: fieldValue(form, 'desiredMonthlyIncome'),
        monthlyExpenses: fieldValue(form, 'monthlyExpenses'),
        billableHoursPerWeek: fieldValue(form, 'billableHoursPerWeek'),
        weeksPerMonth: fieldValue(form, 'weeksPerMonth'),
        reservePercent: fieldValue(form, 'reservePercent'),
        projectHours: fieldValue(form, 'projectHours'),
        projectExpenses: fieldValue(form, 'projectExpenses')
      });
      setResult(form, [
        { label: 'ساعات قابلة للفوترة شهريًا', value: formatNumber(r.billableHoursMonth) },
        { label: 'سعر الساعة اللازم', value: money(r.hourlyRate) },
        { label: 'سعر اليوم (8 ساعات)', value: money(r.dayRate) },
        { label: 'سعر المشروع التقديري', value: money(r.projectPrice) }
      ]);
    },
    words: function (form) {
      var amount = fieldValue(form, 'amount');
      var currency = fieldText(form, 'currency');
      setResult(form, [
        { label: 'المبلغ بالأرقام', value: money(amount, currency === 'EGP' ? 'جنيه' : 'ريال') },
        { label: 'المبلغ بالكلمات', value: amountToWords(amount, currency) }
      ]);
    }
  };

  document.querySelectorAll('form[data-calculator]').forEach(function (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      try {
        handlers[form.dataset.calculator](form);
      } catch (err) {
        setError(form, err.message || 'تحقق من المدخلات.');
      }
    });
    form.addEventListener('reset', function () {
      window.setTimeout(function () {
        var box = form.querySelector('[data-result]');
        var error = form.querySelector('[data-error]');
        if (box) box.hidden = true;
        if (error) error.hidden = true;
        form.dataset.resultText = '';
      }, 0);
    });
    var copyButton = form.querySelector('[data-copy-result]');
    if (copyButton) {
      copyButton.addEventListener('click', function () {
        var text = form.dataset.resultText || '';
        if (!text) {
          setError(form, 'احسب أولًا ثم انسخ النتيجة.');
          return;
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            copyButton.textContent = 'تم النسخ';
            window.setTimeout(function () { copyButton.textContent = 'نسخ النتيجة'; }, 1600);
          });
        }
      });
    }
  });

  var copyEmailButton = document.querySelector('#copyEmailButton');
  if (copyEmailButton) {
    copyEmailButton.addEventListener('click', function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText('mowalidc@gmail.com').then(function () {
          copyEmailButton.textContent = 'تم النسخ';
          window.setTimeout(function () { copyEmailButton.textContent = 'نسخ البريد الإلكتروني'; }, 1600);
        });
      }
    });
  }

  var contactForm = document.querySelector('#contactForm');
  if (contactForm) {
    contactForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var name = fieldText(contactForm, 'name').trim();
      var subject = fieldText(contactForm, 'subject').trim() || 'رسالة من موقع هامش';
      var message = fieldText(contactForm, 'message').trim();
      var body = (name ? 'الاسم: ' + name + '\n\n' : '') + message;
      window.location.href = 'mailto:mowalidc@gmail.com?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
    });
  }

  var search = document.querySelector('#toolSearch');
  if (search) {
    search.addEventListener('input', function () {
      var q = search.value.trim().toLowerCase();
      document.querySelectorAll('[data-tool-card]').forEach(function (card) {
        card.style.display = card.textContent.toLowerCase().includes(q) ? '' : 'none';
      });
    });
  }
})();
