// The customer picker on each card payment waiting to be sorted.
// Everything from the server goes on the page as text, never as HTML.
(function () {
  "use strict";

  function prettyPhone(p) {
    var m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p || "");
    return m ? m[1] + "-" + m[2] + "-" + m[3] : p || "";
  }

  document.querySelectorAll("[data-pick-customer]").forEach(function (form) {
    var input = form.elements.customer_name;
    var chosen = form.elements.customer_id;
    var results = form.querySelector("[data-results]");
    var onAccount = form.querySelector('button[value="account"]');
    var timer = null;
    var asked = 0;

    function sync() {
      onAccount.disabled = !chosen.value;
    }

    function pick(customer) {
      chosen.value = customer.id;
      input.value = customer.name || prettyPhone(customer.phone);
      results.hidden = true;
      sync();
    }

    function show(customers) {
      results.textContent = "";
      customers.forEach(function (c) {
        var button = document.createElement("button");
        button.type = "button";
        var name = document.createElement("strong");
        name.textContent = c.name || "Unnamed";
        var phone = document.createElement("div");
        phone.className = "muted";
        phone.textContent = c.phone ? prettyPhone(c.phone) : "No phone number on file";
        button.append(name, phone);
        button.addEventListener("click", function () {
          pick(c);
        });
        results.appendChild(button);
      });
      if (!customers.length) {
        var none = document.createElement("p");
        none.className = "muted pad";
        none.textContent = "No customers found.";
        results.appendChild(none);
      }
      results.hidden = false;
    }

    input.addEventListener("input", function () {
      // Typing over a name un-picks it, so what's written is always who it is.
      chosen.value = "";
      sync();
      clearTimeout(timer);
      var q = input.value.trim();
      if (q.length < 2) {
        results.hidden = true;
        return;
      }
      timer = setTimeout(function () {
        var mine = ++asked;
        fetch("/api/inbox/customers?q=" + encodeURIComponent(q), { credentials: "same-origin" })
          .then(function (r) {
            if (r.redirected) window.location.href = "/login";
            return r.json();
          })
          .then(function (data) {
            if (mine === asked && !chosen.value) show(data.customers || []);
          })
          .catch(function () {});
      }, 300);
    });

    // Enter in a text box must not press "Put on their account" by accident.
    form.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && e.target.tagName === "INPUT") e.preventDefault();
    });

    // One press is enough.
    form.addEventListener("submit", function () {
      setTimeout(function () {
        form.querySelectorAll("button").forEach(function (b) {
          b.disabled = true;
        });
      }, 0);
    });

    sync();
  });
})();
