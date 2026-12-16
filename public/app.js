// Progressive enhancement only; every flow also works without JavaScript.
(function () {
  // Job form: show fee fields only for paid jobs.
  var paid = document.querySelectorAll('input[name="is_paid"]');
  function syncFee() { var on = document.querySelector('input[name="is_paid"]:checked'); var box = document.getElementById('fee-fields'); if (box && on) box.hidden = on.value !== '1'; }
  paid.forEach(function (el) { el.addEventListener('change', syncFee); }); syncFee();
  // Job form: show job-fair fields only for job fairs.
  var lt = document.querySelector('select[name="listing_type"]');
  function syncFair() { var box = document.getElementById('fair-fields'); if (box && lt) box.hidden = lt.value !== 'job_fair'; }
  if (lt) { lt.addEventListener('change', syncFair); syncFair(); }
  // Confirm dangerous actions.
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) { if (!confirm(f.getAttribute('data-confirm'))) e.preventDefault(); });
  });
  // Prevent double submission (e.g. double-clicking Pay Now).
  document.querySelectorAll('form[data-once]').forEach(function (f) {
    f.addEventListener('submit', function () { f.querySelectorAll('button').forEach(function (b) { b.disabled = true; b.textContent = 'Please wait…'; }); });
  });
  // Status page: poll the server (which re-checks with the gateway) while a payment is pending.
  var st = document.getElementById('status-poll');
  if (st) {
    var tries = 0;
    var t = setInterval(function () {
      if (++tries > 40) return clearInterval(t);
      fetch(st.getAttribute('data-url'), { headers: { Accept: 'application/json' } }).then(function (r) { return r.json(); }).then(function (j) {
        if (j.payment_status !== st.getAttribute('data-status')) location.reload();
      }).catch(function () {});
    }, 3000);
  }
  // Razorpay Checkout (real gateway). Options come from a JSON data block rendered by the server.
  var rz = document.getElementById('rzp-options');
  if (rz && window.Razorpay) {
    var opts = JSON.parse(rz.textContent);
    var btn = document.getElementById('rzp-open');
    btn.addEventListener('click', function (e) { e.preventDefault(); new window.Razorpay(opts).open(); });
  }
})();
