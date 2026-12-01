// ======================================================
// DÉPÔT SARAH V2
// APP.JS — APPLICATION PRINCIPALE
// VERSION HARMONISÉE + ORCHESTRATION MULTI-DÉPÔTS
// Compatible offline.js v5 — v7
// ======================================================

// ======================================================
// 1. IMPORTATIONS
// ======================================================

import {
    currentUserRole,
    approveUser,
    rejectUser,
    setCurrentAccountMode,
    ACCOUNT_MODES
} from "./auth.js";

import {
    loadTenantContext,
    clearTenantContext,
    currentTenantId
} from "./tenant-context.js";

import {
    addProduct,
    getProducts,
    updateProduct,
    deleteProduct,
    updateStock,

    addCustomer,
    getCustomers,

    addSupplier,
    getSuppliers,

    createSale,
    getSales,

    recordCustomerPayment,
    getCustomerPayments,

    createPurchase,
    getPurchases,

    addExpense,
    getExpenses,

    recordLoss,
    getLosses,

    getStockMovements,
    getFinancialSummary,
    deleteSale
} from "./database-router.js";

import {
    enqueueOperation,
    syncPendingOperations,
    countPendingOperations,
    countFailedOperations,
    cleanCompletedOperations,
    isOnline,
    listenToConnection,
    offlineResetSession
} from "./offline.js";

import { db } from "./firebase.js";

import {
    collection,
    getDocs,
    addDoc,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";


// ======================================================
// 2. VARIABLES GLOBALES
// ======================================================

let products = [];
let customers = [];
let sales = [];
let suppliers = [];
let purchases = [];
let expenses = [];
let losses = [];
let customerPayments = [];
let stockMovements = [];
let financialSummary = {};

let loading = false;
let currentUser = null;
let currentRole = null;
let currentManagementSection = null;

// --- État d'orchestration multi-dépôts ---
let sessionUid = null;
let pendingSessionUid = null;
let applicationStarted = false;
let applicationBlocked = false;

// --- Protection des démarrages concurrents ---
let startAttemptInProgress = false;
let lastStartAttemptAt = 0;
const RETRY_COOLDOWN_MS = 3000;

// --- Jeton de session pour les chargements asynchrones ---
let loadSessionToken = 0;

// --- Jeton d'authentification ---
let authSessionToken = 0;

// --- Écouteur de connexion ---
let connectionUnsubscribe = null;


// ======================================================
// 3. OUTILS GÉNÉRAUX
// ======================================================

const $ = (id) => document.getElementById(id);

function money(value) {
    return new Intl.NumberFormat("fr-FR", {
        maximumFractionDigits: 0
    }).format(Number(value) || 0) + " FCFA";
}

function number(value) { return Number(value) || 0; }

function today() { return new Date().toLocaleDateString("fr-CA"); }

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;",
        '"': "&quot;", "'": "&#039;"
    })[char]);
}

function operationId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return "op-" + Date.now() + "-" + Math.random().toString(36).slice(2);
}

function showSyncStatus(message) {
    const element = $("sync-status");
    if (element) element.textContent = message;
}

function showMessage(message) { alert(message); }

function getDate(value) {
    if (!value) return "Date inconnue";
    if (value.toDate) return value.toDate().toLocaleString("fr-FR");
    const date = new Date(value);
    return isNaN(date.getTime()) ? "Date inconnue" : date.toLocaleString("fr-FR");
}

function isToday(value) {
    if (!value) return false;
    let date = value.toDate ? value.toDate() : new Date(value);
    return !isNaN(date.getTime()) && date.toLocaleDateString("fr-CA") === today();
}

function getStock(product) {
    return number(product.totalBottles ?? product.qty ?? product.quantity ?? 0);
}

function getUnits(product) {
    return Math.max(1, number(product.unitsPerCrate || product.units || 12));
}

function getProductName(id) {
    return products.find(p => p.id === id)?.name || "Produit inconnu";
}

function getCustomerName(id) {
    return customers.find(c => c.id === id)?.name || "Client de passage";
}

function getSupplierName(id) {
    return suppliers.find(s => s.id === id)?.name || "Fournisseur inconnu";
}

function requireAdmin() {
    if (currentRole !== "admin") {
        showMessage("Cette opération est réservée à l'administrateur.");
        return false;
    }
    return true;
}

function activeTenantId() {
    return currentTenantId ?? null;
}

function isLegacyMode() {
    return activeTenantId() === null;
}


// ======================================================
// 3bis. CLASSIFICATION DES ERREURS TENANT
// ======================================================

function classifyTenantError(error) {
    if (!error) return { code: "UNKNOWN", message: "Erreur inconnue." };

    const message = String(error.message || "");
    const firebaseCode = error.code || "";

    if (firebaseCode === "unavailable" ||
        firebaseCode === "deadline-exceeded" ||
        firebaseCode === "network-request-failed") {
        return {
            code: "NETWORK",
            message: "Connexion Internet requise pour vérifier votre dépôt. " +
                "Réessayez une fois la connexion rétablie."
        };
    }

    if (firebaseCode === "permission-denied" ||
        firebaseCode === "unauthenticated") {
        return {
            code: "FORBIDDEN",
            message: "Accès refusé par le serveur. Vérifiez vos autorisations."
        };
    }

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return {
            code: "NETWORK",
            message: "Vous êtes hors connexion. Une connexion Internet " +
                "est nécessaire pour vérifier votre dépôt."
        };
    }

    if (message === "Aucun utilisateur connecté.")
        return { code: "NO_USER", message: "Aucune session active." };

    if (message === "Aucun dépôt associé à ce compte.")
        return { code: "NO_TENANT", message };

    if (message === "Profil utilisateur introuvable.")
        return {
            code: "FORBIDDEN",
            message: "Profil utilisateur introuvable. Contactez l'administrateur."
        };

    if (message === "Accès à ce dépôt non autorisé.")
        return {
            code: "FORBIDDEN",
            message: "Vous n'êtes pas membre de ce dépôt. Accès refusé."
        };

    if (message === "Votre accès à ce dépôt est désactivé.")
        return {
            code: "INACTIVE",
            message: "Votre accès à ce dépôt a été désactivé. Contactez le propriétaire."
        };

    if (message === "Dépôt introuvable.")
        return {
            code: "FORBIDDEN",
            message: "Le dépôt associé à votre compte est introuvable."
        };

    if (message === "Rôle de dépôt invalide ou manquant. Contactez le propriétaire du dépôt.")
        return {
            code: "FORBIDDEN",
            message: message
        };

    return {
        code: "UNKNOWN",
        message: "Impossible de vérifier votre contexte de dépôt. " +
            "Réessayez ou contactez l'administrateur."
    };
}

async function tryLoadTenantContext(user) {
    try {
        const context = await loadTenantContext(user);
        if (!context || !context.tenantId) {
            return {
                ok: false,
                code: "UNKNOWN",
                message: "Contexte de dépôt incomplet. Contactez l'administrateur."
            };
        }
        return { ok: true, context };
    } catch (error) {
        const classified = classifyTenantError(error);
        return {
            ok: false,
            code: classified.code,
            message: classified.message,
            original: error
        };
    }
}


// ======================================================
// 3ter. CLASSIFICATION LEGACY / TENANT / UNKNOWN
// ======================================================
// C1 : un role === "operator" est LEGACY systématiquement.
// Le test accessSource a été retiré (obsolète avec auth.js v3).

function classifySessionProfile(detail) {
    if (!detail) return "UNKNOWN";

    const role = detail.role || currentUserRole;
    const accountMode = detail.accountMode;

    if (accountMode === ACCOUNT_MODES.TENANT) return "TENANT";
    if (role === "owner" || role === "employee") return "TENANT";
    if (role === "admin") return "LEGACY";
    if (role === "operator") return "LEGACY";
    return "UNKNOWN";
}


// ======================================================
// 3quater. VÉRIFICATION DE SESSION
// ======================================================

function sessionStillValid(snapshot) {
    if (!snapshot) return false;
    if (snapshot.authToken !== authSessionToken) return false;
    if (!currentUser || currentUser.uid !== snapshot.userUid) return false;
    if (snapshot.sessionUid !== sessionUid) return false;
    return true;
}

function captureSessionSnapshot() {
    return {
        authToken: authSessionToken,
        userUid: currentUser ? currentUser.uid : null,
        sessionUid: sessionUid
    };
}


// ======================================================
// 4. CHARGEMENT DES DONNÉES — protégé contre les changements de session
// ======================================================

async function loadAllData() {
    if (loading || !currentUser) return;
    if (applicationBlocked) return;

    const myToken = loadSessionToken;
    const myUserUid = currentUser.uid;
    const myTenantId = activeTenantId();

    loading = true;

    try {
        showSyncStatus("Chargement des données...");

        const results = await Promise.allSettled([
            getProducts(), getCustomers(), getSales(), getSuppliers(),
            getPurchases(), getExpenses(), getLosses(),
            getCustomerPayments(), getStockMovements(), getFinancialSummary()
        ]);

        if (myToken !== loadSessionToken) {
            console.warn("loadAllData : session invalidée, résultats ignorés.");
            return;
        }
        if (!currentUser || currentUser.uid !== myUserUid) {
            console.warn("loadAllData : utilisateur changé, résultats ignorés.");
            return;
        }
        if (activeTenantId() !== myTenantId) {
            console.warn("loadAllData : tenant changé, résultats ignorés.");
            return;
        }
        if (applicationBlocked) return;

        const setters = [
            v => products = v, v => customers = v, v => sales = v,
            v => suppliers = v, v => purchases = v, v => expenses = v,
            v => losses = v, v => customerPayments = v,
            v => stockMovements = v, v => financialSummary = v
        ];

        const names = [
            "Produits", "Clients", "Ventes", "Fournisseurs",
            "Approvisionnements", "Dépenses", "Pertes",
            "Paiements clients", "Mouvements de stock", "Résumé financier"
        ];

        let errors = [];
        results.forEach((result, index) => {
            if (result.status === "fulfilled") {
                setters[index](result.value || (index === 9 ? {} : []));
            } else {
                errors.push(names[index]);
                console.error("Erreur chargement " + names[index], result.reason);
            }
        });

        if (myToken !== loadSessionToken) return;

        renderEverything();

        if (errors.length === 0) {
            showSyncStatus(isOnline()
                ? "Connecté — données actualisées"
                : "Hors connexion");
        } else {
            showSyncStatus("Chargement partiel — vérifie Firebase");
            console.warn("Erreurs :", errors);
        }
    } catch (error) {
        if (myToken === loadSessionToken) {
            console.error(error);
            showSyncStatus("Erreur de chargement des données");
        }
    } finally {
        if (myToken === loadSessionToken) {
            loading = false;
        }
    }
}


// ======================================================
// 5. TABLEAU DE BORD
// ======================================================

function renderDashboard() {
    const summary = financialSummary || {};

    const stockBottles = products.reduce((t, p) => t + getStock(p), 0);
    const stockValue = products.reduce(
        (t, p) => t + getStock(p) * number(p.purchasePrice), 0);
    const dailySales = sales.filter(s => isToday(s.date || s.createdAt))
        .reduce((t, s) => t + number(s.total), 0);
    const dailyExpenses = expenses.filter(e => isToday(e.date || e.createdAt))
        .reduce((t, e) => t + number(e.amount), 0);
    const dailyProfit = sales.filter(s => isToday(s.date || s.createdAt))
        .reduce((t, s) => t + number(s.profit ?? s.estimatedProfit), 0);
    const totalDebts = customers.reduce((t, c) => t + number(c.debt), 0);

    if ($("stat-products")) $("stat-products").textContent = products.length;
    if ($("stat-stock")) $("stat-stock").textContent = stockBottles.toLocaleString("fr-FR");
    if ($("stat-stock-cost")) $("stat-stock-cost").textContent = money(summary.stockValue ?? stockValue);
    if ($("stat-sales")) $("stat-sales").textContent = money(summary.dailySales ?? dailySales);
    if ($("stat-profit")) $("stat-profit").textContent = money(summary.dailyProfit ?? dailyProfit);
    if ($("stat-expenses")) $("stat-expenses").textContent = money(summary.dailyExpenses ?? dailyExpenses);
    if ($("stat-debts")) $("stat-debts").textContent = money(summary.totalCustomerDebt ?? totalDebts);

    renderLowStock();
}

function renderLowStock() {
    const container = $("low-stock-alerts");
    if (!container) return;

    const lowProducts = products.filter(product => {
        const threshold = number(product.lowStockThreshold ?? 12);
        return getStock(product) <= threshold;
    });

    if (!lowProducts.length) {
        container.innerHTML = "Aucune alerte de stock faible.";
        return;
    }

    container.innerHTML = lowProducts.map(product => `
        <div class="alert alert-warning">
            <strong>${escapeHTML(product.name)}</strong>
            — Stock restant : ${getStock(product)} bouteille(s)
        </div>
    `).join("");
}


// ======================================================
// 6. GESTION DU STOCK
// ======================================================

function renderProducts() {
    const container = $("products-table");
    if (!container) return;

    if (!products.length) {
        container.innerHTML = `<tr><td colspan="5">Aucun produit enregistré.</td></tr>`;
        return;
    }

    container.innerHTML = products.map(product => `
        <tr>
            <td>
                <strong>${escapeHTML(product.name)}</strong>
                <br>${escapeHTML(product.brand || product.format || "")}
            </td>
            <td>${getStock(product)} bouteilles</td>
            <td>${money(product.purchasePrice)}</td>
            <td>${money(product.sellingPrice)}</td>
            <td>
                <button type="button" data-action="adjust-stock" data-id="${escapeHTML(product.id)}">Ajuster</button>
                <button type="button" data-action="edit-product" data-id="${escapeHTML(product.id)}">Modifier</button>
                ${currentRole === "admin" ? `
                    <button type="button" data-action="delete-product" data-id="${escapeHTML(product.id)}">Supprimer</button>
                ` : ""}
            </td>
        </tr>
    `).join("");
}

async function handleProductForm(event) {
    event.preventDefault();

    const data = {
        name: $("product-name").value.trim(),
        brand: $("product-brand").value.trim(),
        unitsPerCrate: number($("product-units").value),
        totalBottles: number($("product-quantity").value),
        purchasePrice: number($("product-cost").value),
        sellingPrice: number($("product-price").value),
        lowStockThreshold: number($("product-threshold").value)
    };

    if (!data.name) return showMessage("Le nom du produit est obligatoire.");
    if (data.unitsPerCrate <= 0) return showMessage("Le nombre de bouteilles par casier doit être positif.");
    if (!isOnline()) return showMessage("L'ajout de produit nécessite une connexion Internet.");

    try {
        await addProduct(data);
        event.target.reset();
        $("product-units").value = 12;
        $("product-quantity").value = 0;
        $("product-threshold").value = 12;
        await loadAllData();
        showMessage("Produit enregistré avec succès.");
    } catch (error) {
        console.error(error);
        showMessage("Impossible d'enregistrer le produit.");
    }
}

async function adjustProductStock(id) {
    const product = products.find(p => p.id === id);
    if (!product) return;

    const answer = prompt(
        "Stock actuel : " + getStock(product) +
        "\nEntrez la variation de stock.\n" +
        "Exemple : 24 pour ajouter, -12 pour retirer.");
    if (answer === null) return;

    const variation = Number(answer);
    if (!Number.isInteger(variation) || variation === 0)
        return showMessage("Variation invalide.");
    if (getStock(product) + variation < 0)
        return showMessage("Stock insuffisant.");

    try {
        await updateStock(id, variation, "Ajustement manuel");
        await loadAllData();
        showMessage("Stock ajusté.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'ajustement.");
    }
}

async function editProduct(id) {
    const product = products.find(p => p.id === id);
    if (!product) return;

    const name = prompt("Nom du produit :", product.name);
    if (name === null || !name.trim()) return;

    const cost = prompt("Prix d'achat par bouteille :", product.purchasePrice);
    if (cost === null) return;

    const price = prompt("Prix de vente par bouteille :", product.sellingPrice);
    if (price === null) return;

    try {
        await updateProduct(id, {
            name: name.trim(),
            purchasePrice: number(cost),
            sellingPrice: number(price)
        });
        await loadAllData();
        showMessage("Produit modifié.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant la modification.");
    }
}

async function removeProduct(id) {
    if (!requireAdmin()) return;
    if (!confirm("Supprimer définitivement ce produit ?")) return;

    try {
        await deleteProduct(id);
        await loadAllData();
        showMessage("Produit supprimé.");
    } catch (error) {
        console.error(error);
        showMessage("Impossible de supprimer ce produit.");
    }
}


// ======================================================
// 7. LISTES DÉROULANTES
// ======================================================

function renderSelects() {
    const productSelect = $("sale-product");
    if (productSelect) {
        productSelect.innerHTML = `
            <option value="">Choisir une boisson</option>
            ${products.map(p => `
                <option value="${escapeHTML(p.id)}">${escapeHTML(p.name)} — Stock : ${getStock(p)}</option>
            `).join("")}
        `;
    }

    const customerSelect = $("sale-customer");
    if (customerSelect) {
        customerSelect.innerHTML = `
            <option value="">Client de passage</option>
            ${customers.map(c => `
                <option value="${escapeHTML(c.id)}">${escapeHTML(c.name)}</option>
            `).join("")}
        `;
    }
}

function updateSalePrices() {
    const id = $("sale-product")?.value;
    const product = products.find(p => p.id === id);
    if (!product) return;

    const units = getUnits(product);
    if ($("sale-bottle-price")) $("sale-bottle-price").value = number(product.sellingPrice);
    if ($("sale-crate-price")) {
        $("sale-crate-price").value = number(product.cratePrice) ||
            number(product.sellingPrice) * units;
    }
}


// ======================================================
// 8. VENTES
// ======================================================

function calculateSaleTotal() {
    const crates = number($("sale-crates")?.value);
    const bottles = number($("sale-bottles")?.value);
    const cratePrice = number($("sale-crate-price")?.value);
    const bottlePrice = number($("sale-bottle-price")?.value);
    return crates * cratePrice + bottles * bottlePrice;
}

async function handleSaleForm(event) {
    event.preventDefault();

    const productId = $("sale-product").value;
    const product = products.find(p => p.id === productId);
    if (!product) return showMessage("Choisis une boisson.");

    const crates = number($("sale-crates").value);
    const extraBottles = number($("sale-bottles").value);
    const unitsPerCrate = getUnits(product);
    const quantity = crates * unitsPerCrate + extraBottles;

    if (quantity <= 0) return showMessage("La quantité vendue doit être positive.");
    if (quantity > getStock(product)) return showMessage("Stock insuffisant.");

    const cratePrice = number($("sale-crate-price").value);
    const bottlePrice = number($("sale-bottle-price").value);
    const total = crates * cratePrice + extraBottles * bottlePrice;

    const paymentMode = $("sale-payment").value;
    let amountPaid = number($("sale-amount-paid").value);

    if (paymentMode === "credit") amountPaid = 0;
    else if (paymentMode !== "partial" && paymentMode !== "credit") amountPaid = total;

    if (amountPaid > total)
        return showMessage("Le montant payé dépasse le montant de la vente.");
    if (paymentMode === "partial" && amountPaid <= 0)
        return showMessage("Indique le montant déjà payé.");
    if ((paymentMode === "credit" || paymentMode === "partial") && !$("sale-customer").value)
        return showMessage("Un client doit être sélectionné pour une vente à crédit ou partielle.");

    const payload = {
        operationId: operationId(),
        items: [{
            productId, crates, extraBottles,
            unitsPerCrate, cratePrice, bottlePrice
        }],
        customerId: $("sale-customer").value || null,
        customerName: $("sale-customer").selectedOptions[0]?.textContent || "Client de passage",
        paymentMode,
        paymentMethod: paymentMode,
        amountPaid
    };

    try {
        if (!isOnline()) {
            await enqueueOperation(
                "createSale", payload, payload.operationId,
                currentUser.uid, activeTenantId()
            );
            event.target.reset();
            await updatePendingStatus();
            showMessage("Vente enregistrée localement. Elle sera synchronisée au retour d'Internet.");
            return;
        }
        await createSale(payload);
        event.target.reset();
        await loadAllData();
        showMessage("Vente enregistrée avec succès.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'enregistrement de la vente : " + (error.message || ""));
    }
}

function renderSales() {
    const container = $("sales-history");
    if (!container) return;

    if (!sales.length) {
        container.innerHTML = "Aucune vente enregistrée.";
        return;
    }

    const sorted = [...sales].sort((a, b) =>
        new Date(b.date || b.createdAt) - new Date(a.date || a.createdAt));

    container.innerHTML = sorted.map(sale => `
        <div class="content-card">
            <strong>Vente : ${money(sale.total)}</strong>
            <p>Client : ${escapeHTML(sale.customerName || "Client de passage")}</p>
            <p>Date : ${getDate(sale.date || sale.createdAt)}</p>
            <p>Payé : ${money(sale.amountPaid)}</p>
            <p>Crédit : ${money(sale.debt)}</p>
            <p>Mode : ${escapeHTML(sale.paymentMethod || "")}</p>
            ${currentRole === "admin" && number(sale.amountPaid) === 0 ? `
                <button type="button" data-action="delete-sale" data-id="${escapeHTML(sale.id)}">Annuler la vente</button>
            ` : ""}
        </div>
    `).join("");
}

async function removeSale(id) {
    if (!requireAdmin()) return;
    if (!confirm("Annuler cette vente ?")) return;

    try {
        await deleteSale(id);
        await loadAllData();
        showMessage("Vente annulée.");
    } catch (error) {
        console.error(error);
        showMessage(error.message || "Impossible d'annuler cette vente.");
    }
}


// ======================================================
// 9. CLIENTS ET CRÉDITS
// ======================================================

async function handleCustomerForm(event) {
    event.preventDefault();

    const data = {
        name: $("customer-name").value.trim(),
        phone: $("customer-phone").value.trim(),
        debt: 0,
        totalPurchases: 0
    };

    if (!data.name) return showMessage("Le nom du client est obligatoire.");

    try {
        await addCustomer(data);
        event.target.reset();
        await loadAllData();
        showMessage("Client enregistré.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'ajout du client.");
    }
}

function renderCustomers() {
    const container = $("customers-list");
    if (!container) return;

    if (!customers.length) {
        container.innerHTML = "Aucun client enregistré.";
        return;
    }

    container.innerHTML = customers.map(customer => `
        <div class="content-card">
            <h3>${escapeHTML(customer.name)}</h3>
            <p>Téléphone : ${escapeHTML(customer.phone || "Non renseigné")}</p>
            <p>Crédit restant : <strong>${money(customer.debt)}</strong></p>
            <button type="button" data-action="customer-payment" data-id="${escapeHTML(customer.id)}">Enregistrer un remboursement</button>
        </div>
    `).join("");
}

async function registerCustomerPayment(id) {
    const customer = customers.find(c => c.id === id);
    if (!customer) return;

    const amount = Number(prompt(
        "Dette actuelle : " + money(customer.debt) +
        "\nMontant remboursé :"));
    if (!Number.isFinite(amount) || amount <= 0)
        return showMessage("Montant invalide.");
    if (amount > number(customer.debt))
        return showMessage("Le montant dépasse la dette du client.");

    const method = prompt("Mode de paiement : espèces, Orange Money ou MTN MoMo", "Espèces");
    if (method === null) return;

    const payload = {
        operationId: operationId(),
        customerId: id, amount, method,
        note: "Remboursement client"
    };

    try {
        if (!isOnline()) {
            await enqueueOperation(
                "recordCustomerPayment", payload, payload.operationId,
                currentUser.uid, activeTenantId()
            );
            await updatePendingStatus();
            showMessage("Remboursement enregistré localement. Synchronisation en attente.");
            return;
        }
        await recordCustomerPayment(payload);
        await loadAllData();
        showMessage("Remboursement enregistré.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant le remboursement.");
    }
}


// ======================================================
// 10. FOURNISSEURS
// ======================================================

function renderSuppliers() {
    const container = $("suppliers-list");
    if (!container) return;

    container.innerHTML = `
        <form data-form="supplier">
            <label>Nom du fournisseur</label>
            <input name="name" required>
            <label>Téléphone</label>
            <input name="phone" type="tel">
            <label>Adresse</label>
            <input name="address">
            <button type="submit">Ajouter le fournisseur</button>
        </form>
        <hr>
        ${suppliers.map(s => `
            <div class="content-card">
                <strong>${escapeHTML(s.name)}</strong>
                <p>${escapeHTML(s.phone || "")}</p>
                <p>Dette fournisseur : ${money(s.debt)}</p>
            </div>
        `).join("")}
    `;

    container.querySelector('form[data-form="supplier"]')
        ?.addEventListener("submit", handleSupplierForm);
}

async function handleSupplierForm(event) {
    event.preventDefault();
    const form = event.target;
    const get = (name) => form.querySelector(`[name="${name}"]`)?.value?.trim() || "";

    try {
        await addSupplier({
            name: get("name"),
            phone: get("phone"),
            address: get("address"),
            debt: 0
        });
        await loadAllData();
        showMessage("Fournisseur enregistré.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'ajout du fournisseur.");
    }
}


// ======================================================
// 11. APPROVISIONNEMENTS — deux formulaires indépendants
// ======================================================

function buildPurchaseFormHTML(formKey) {
    return `
        <form data-form="purchase-${formKey}">
            <label>Fournisseur</label>
            <select name="supplier">
                <option value="">Aucun fournisseur</option>
                ${suppliers.map(s => `
                    <option value="${escapeHTML(s.id)}">${escapeHTML(s.name)}</option>
                `).join("")}
            </select>
            <label>Boisson</label>
            <select name="product" required>
                <option value="">Choisir une boisson</option>
                ${products.map(p => `
                    <option value="${escapeHTML(p.id)}">${escapeHTML(p.name)}</option>
                `).join("")}
            </select>
            <label>Nombre de casiers</label>
            <input type="number" name="crates" min="0" value="0">
            <label>Bouteilles supplémentaires</label>
            <input type="number" name="bottles" min="0" value="0">
            <label>Prix d'achat par bouteille</label>
            <input type="number" name="price" min="0" required>
            <label>Montant payé</label>
            <input type="number" name="paid" min="0" value="0">
            <button type="submit">Enregistrer l'approvisionnement</button>
        </form>
    `;
}

function buildPurchaseHistoryHTML() {
    return purchases.map(p => `
        <div class="content-card">
            <strong>Approvisionnement : ${money(p.total)}</strong>
            <p>Fournisseur : ${escapeHTML(p.supplierName || "Non renseigné")}</p>
            <p>Payé : ${money(p.amountPaid)}</p>
            <p>Dette : ${money(p.debt)}</p>
            <p>Date : ${getDate(p.date || p.createdAt)}</p>
        </div>
    `).join("");
}

function renderPurchases() {
    const stockContainer = $("purchases-list");
    const managementContainer = $("management-purchases");
    const history = buildPurchaseHistoryHTML();

    if (stockContainer) {
        stockContainer.innerHTML = buildPurchaseFormHTML("stock") + "<hr>" + history;
        stockContainer.querySelector('form[data-form="purchase-stock"]')
            ?.addEventListener("submit", handlePurchaseForm);
    }

    if (managementContainer) {
        managementContainer.innerHTML = buildPurchaseFormHTML("management") + "<hr>" + history;
        managementContainer.querySelector('form[data-form="purchase-management"]')
            ?.addEventListener("submit", handlePurchaseForm);
    }
}

async function handlePurchaseForm(event) {
    event.preventDefault();
    const form = event.target;
    const get = (name) => form.querySelector(`[name="${name}"]`);
    const getValue = (name) => get(name)?.value?.trim() || "";

    const productId = getValue("product");
    const product = products.find(p => p.id === productId);
    if (!product) return showMessage("Choisis une boisson.");

    const crates = number(getValue("crates"));
    const extraBottles = number(getValue("bottles"));
    const unitsPerCrate = getUnits(product);
    const quantity = crates * unitsPerCrate + extraBottles;
    const purchasePrice = number(getValue("price"));
    const amountPaid = number(getValue("paid"));

    if (quantity <= 0 || purchasePrice <= 0)
        return showMessage("Quantité ou prix invalide.");

    const total = quantity * purchasePrice;
    if (amountPaid > total)
        return showMessage("Le paiement dépasse le total.");

    const supplierSelect = get("supplier");
    const supplierId = supplierSelect?.value || null;
    const supplierName = supplierSelect?.selectedOptions[0]?.textContent || "";

    const payload = {
        operationId: operationId(),
        supplierId,
        supplierName,
        amountPaid,
        items: [{
            productId, crates, extraBottles,
            unitsPerCrate, purchasePrice
        }]
    };

    try {
        if (!isOnline()) {
            await enqueueOperation(
                "createPurchase", payload, payload.operationId,
                currentUser.uid, activeTenantId()
            );
            await updatePendingStatus();
            showMessage("Approvisionnement enregistré localement. Synchronisation en attente.");
            return;
        }
        await createPurchase(payload);
        await loadAllData();
        showMessage("Approvisionnement enregistré.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'approvisionnement.");
    }
}


// ======================================================
// 12. DÉPENSES
// ======================================================

function renderExpenses() {
    const container = $("expenses-list");
    if (!container) return;

    container.innerHTML = `
        <form data-form="expense">
            <label>Libellé</label>
            <input name="title" required>
            <label>Catégorie</label>
            <select name="category">
                <option value="Transport">Transport</option>
                <option value="Électricité">Électricité</option>
                <option value="Loyer">Loyer</option>
                <option value="Personnel">Personnel</option>
                <option value="Entretien">Entretien</option>
                <option value="Autre">Autre</option>
            </select>
            <label>Montant (FCFA)</label>
            <input type="number" name="amount" min="1" required>
            <label>Description</label>
            <textarea name="description"></textarea>
            <button type="submit">Enregistrer la dépense</button>
        </form>
        <hr>
        ${expenses.map(e => `
            <div class="content-card">
                <strong>${escapeHTML(e.title || e.name || "Dépense")}</strong>
                <p>${escapeHTML(e.category || "")}</p>
                <p>${money(e.amount)}</p>
                <p>${getDate(e.date || e.createdAt)}</p>
            </div>
        `).join("")}
    `;

    container.querySelector('form[data-form="expense"]')
        ?.addEventListener("submit", handleExpenseForm);
}

async function handleExpenseForm(event) {
    event.preventDefault();
    const form = event.target;
    const get = (name) => form.querySelector(`[name="${name}"]`);

    if (!isOnline())
        return showMessage("Connecte-toi à Internet pour enregistrer cette dépense.");

    try {
        await addExpense({
            title: get("title").value.trim(),
            category: get("category").value,
            amount: number(get("amount").value),
            description: get("description").value.trim()
        });
        await loadAllData();
        showMessage("Dépense enregistrée.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'enregistrement.");
    }
}


// ======================================================
// 13. PERTES ET BOUTEILLES CASSÉES
// ======================================================

function renderLosses() {
    const container = $("losses-list");
    if (!container) return;

    container.innerHTML = `
        <form data-form="loss">
            <label>Boisson concernée</label>
            <select name="product" required>
                <option value="">Choisir une boisson</option>
                ${products.map(p => `
                    <option value="${escapeHTML(p.id)}">${escapeHTML(p.name)} — Stock : ${getStock(p)}</option>
                `).join("")}
            </select>
            <label>Nombre de bouteilles perdues</label>
            <input type="number" name="quantity" min="1" required>
            <label>Motif</label>
            <select name="reason">
                <option value="Bouteilles cassées">Bouteilles cassées</option>
                <option value="Produits périmés">Produits périmés</option>
                <option value="Perte">Perte</option>
                <option value="Autre">Autre</option>
            </select>
            <button type="submit">Enregistrer la perte</button>
        </form>
        <hr>
        ${losses.map(loss => `
            <div class="content-card">
                <strong>${escapeHTML(loss.productName || "Produit")}</strong>
                <p>Quantité : ${number(loss.quantity)}</p>
                <p>Motif : ${escapeHTML(loss.reason || "")}</p>
                <p>Valeur estimée : ${money(loss.estimatedValue)}</p>
                <p>Date : ${getDate(loss.date || loss.createdAt)}</p>
            </div>
        `).join("")}
    `;

    container.querySelector('form[data-form="loss"]')
        ?.addEventListener("submit", handleLossForm);
}

async function handleLossForm(event) {
    event.preventDefault();
    const form = event.target;
    const get = (name) => form.querySelector(`[name="${name}"]`);

    const productId = get("product").value;
    const product = products.find(p => p.id === productId);
    const quantity = number(get("quantity").value);

    if (!product || quantity <= 0)
        return showMessage("Informations invalides.");
    if (quantity > getStock(product))
        return showMessage("La perte dépasse le stock disponible.");
    if (!isOnline())
        return showMessage("Connecte-toi à Internet pour enregistrer une perte.");

    try {
        await recordLoss({
            productId, quantity,
            reason: get("reason").value,
            description: ""
        });
        await loadAllData();
        showMessage("Perte enregistrée.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'enregistrement de la perte.");
    }
}


// ======================================================
// 14. CLÔTURE DE CAISSE — bloquée en TENANT
// ======================================================
//
// ATTENTION — dépendance connue :
// En mode TENANT, la collection globale "cashClosures" n'est
// PAS isolée par dépôt. Tant que les fonctions dédiées ne sont
// pas intégrées à tenant-business-database.js et database-router.js,
// l'accès est EXPLICITEMENT INTERDIT en mode TENANT.
//
// Aucun appel Firestore n'est effectué en TENANT : ni lecture,
// ni écriture. Le fonctionnement LEGACY reste identique.

async function renderCashClosures() {
    const container = $("cash-closures");
    if (!container) return;

    if (!isLegacyMode()) {
        container.innerHTML = `
            <div class="content-card">
                <h3>Clôture de caisse</h3>
                <p>Cette fonctionnalité n'est pas encore disponible en mode dépôt.</p>
                <p>L'intégration multi-dépôts de la clôture de caisse
                est en cours. Utilisez la version LEGACY pour cette
                opération, ou contactez l'administrateur.</p>
            </div>
        `;
        return;
    }

    try {
        const snapshot = await getDocs(collection(db, "cashClosures"));
        const closures = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));

        container.innerHTML = `
            <h3>Nouvelle clôture</h3>
            <form data-form="cash">
                <label>Montant en espèces</label>
                <input type="number" name="amount" min="0" required>
                <label>Commentaire</label>
                <textarea name="note"></textarea>
                <button type="submit">Enregistrer la clôture</button>
            </form>
            <hr>
            <h3>Historique des clôtures</h3>
            ${closures.map(c => `
                <div class="content-card">
                    <strong>${money(c.amount)}</strong>
                    <p>${escapeHTML(c.note || "")}</p>
                    <p>${getDate(c.createdAt)}</p>
                </div>
            `).join("")}
        `;

        container.querySelector('form[data-form="cash"]')
            ?.addEventListener("submit", handleCashForm);
    } catch (error) {
        console.error(error);
        container.textContent = "Impossible de charger les clôtures de caisse.";
    }
}

async function handleCashForm(event) {
    event.preventDefault();

    if (!isLegacyMode()) {
        showMessage(
            "La clôture de caisse n'est pas disponible en mode dépôt. " +
            "Fonctionnalité en cours d'intégration."
        );
        return;
    }

    const form = event.target;
    const get = (name) => form.querySelector(`[name="${name}"]`);
    const amount = number(get("amount").value);

    if (!isOnline())
        return showMessage("Une connexion Internet est nécessaire.");

    try {
        await addDoc(collection(db, "cashClosures"), {
            amount,
            note: get("note").value.trim(),
            date: new Date().toISOString(),
            createdBy: currentUser.uid,
            createdAt: serverTimestamp()
        });
        await renderCashClosures();
        showMessage("Clôture de caisse enregistrée.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant la clôture.");
    }
}


// ======================================================
// 15. RAPPORTS
// ======================================================

function renderReports() {
    const container = $("reports-content");
    if (!container) return;

    const summary = financialSummary || {};

    container.innerHTML = `
        <div class="content-card">
            <h3>Rapport financier</h3>
            <p>Ventes totales : <strong>${money(summary.totalSales)}</strong></p>
            <p>Bénéfice total : <strong>${money(summary.totalProfit)}</strong></p>
            <p>Dépenses : <strong>${money(summary.totalExpenses)}</strong></p>
            <p>Achats : <strong>${money(summary.totalPurchases)}</strong></p>
            <p>Pertes : <strong>${money(summary.totalLosses)}</strong></p>
            <p>Dettes clients : <strong>${money(summary.totalCustomerDebt)}</strong></p>
            <p>Dettes fournisseurs : <strong>${money(summary.totalSupplierDebt)}</strong></p>
            <p>Résultat net estimé : <strong>${money(summary.estimatedNetResult)}</strong></p>
        </div>
        <div class="content-card">
            <h3>Activité du jour</h3>
            <p>Ventes : ${money(summary.dailySales)}</p>
            <p>Bénéfice : ${money(summary.dailyProfit)}</p>
            <p>Dépenses : ${money(summary.dailyExpenses)}</p>
            <p>Pertes : ${money(summary.dailyLosses)}</p>
            <p>Résultat net : ${money(summary.dailyNetResult)}</p>
        </div>
    `;
}


// ======================================================
// 16. GESTION DES UTILISATEURS (LEGACY)
// ======================================================

async function renderUsers() {
    const container = $("users-list");
    if (!container) return;

    if (!requireAdmin()) {
        container.innerHTML = "Accès réservé à l'administrateur.";
        return;
    }

    try {
        const snapshot = await getDocs(collection(db, "userRequests"));
        const requests = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));

        container.innerHTML = requests.map(user => `
            <div class="content-card">
                <strong>${escapeHTML(user.name || "Utilisateur")}</strong>
                <p>${escapeHTML(user.email || "")}</p>
                <p>Statut : ${escapeHTML(user.status || "En attente")}</p>
                ${user.status === "pending" ? `
                    <button type="button" data-action="approve-user"
                        data-id="${escapeHTML(user.uid || user.id)}"
                        data-email="${escapeHTML(user.email || "")}"
                        data-name="${escapeHTML(user.name || "")}">Approuver</button>
                    <button type="button" data-action="reject-user"
                        data-id="${escapeHTML(user.uid || user.id)}">Refuser</button>
                ` : ""}
            </div>
        `).join("");
    } catch (error) {
        console.error(error);
        container.textContent = "Impossible de charger les demandes.";
    }
}

async function handleApproveUser(button) {
    if (!requireAdmin()) return;

    try {
        await approveUser(
            button.dataset.id,
            button.dataset.email,
            button.dataset.name
        );
        await renderUsers();
        showMessage("Utilisateur approuvé comme opérateur.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant l'approbation.");
    }
}

async function handleRejectUser(id) {
    if (!requireAdmin()) return;
    if (!confirm("Refuser cette demande ?")) return;

    try {
        await rejectUser(id);
        await renderUsers();
        showMessage("Demande refusée.");
    } catch (error) {
        console.error(error);
        showMessage("Erreur pendant le refus.");
    }
}


// ======================================================
// 17. SAUVEGARDE DES DONNÉES
// ======================================================

function renderBackup() {
    const container = $("backup-content");
    if (!container) return;

    container.innerHTML = `
        <p>Télécharger une copie des données du dépôt au format JSON.</p>
        <button type="button" id="export-backup">Télécharger la sauvegarde</button>
    `;

    $("export-backup")?.addEventListener("click", exportBackup);
}

async function exportBackup() {
    if (!requireAdmin()) return;

    const backup = {
        application: "Dépôt Sarah",
        version: 2,
        exportDate: new Date().toISOString(),
        products, customers, sales, suppliers,
        purchases, expenses, losses, customerPayments,
        stockMovements, financialSummary
    };

    const blob = new Blob(
        [JSON.stringify(backup, null, 2)],
        { type: "application/json" }
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "depot-sarah-sauvegarde-" + today() + ".json";
    link.click();
    URL.revokeObjectURL(url);
}


// ======================================================
// 18. SYNCHRONISATION HORS CONNEXION — v7
// ======================================================

async function processOfflineOperation(operation, sessionSnapshot) {
    if (!sessionStillValid(sessionSnapshot)) {
        throw new Error("Session invalidée — opération abandonnée.");
    }
    if (applicationBlocked) {
        throw new Error("Session bloquée — opération abandonnée.");
    }
    if (!currentUser) {
        throw new Error("Aucun utilisateur connecté.");
    }
    if (operation.userId !== currentUser.uid) {
        throw new Error("Opération hors contexte utilisateur.");
    }
    const expectedTenant = activeTenantId();
    if ((operation.tenantId ?? null) !== expectedTenant) {
        throw new Error("Opération hors contexte dépôt.");
    }
    if (!sessionStillValid(sessionSnapshot)) {
        throw new Error("Session invalidée — opération abandonnée.");
    }

    const payload = { ...operation.payload, operationId: operation.operationId };

    switch (operation.type) {
        case "createSale": return await createSale(payload);
        case "createPurchase": return await createPurchase(payload);
        case "recordCustomerPayment": return await recordCustomerPayment(payload);
        default:
            throw new Error("Opération hors connexion non reconnue : " + operation.type);
    }
}

async function synchronizeOfflineData() {
    if (applicationBlocked) return;
    if (!currentUser || !isOnline()) return;

    const snapshot = captureSessionSnapshot();

    try {
        showSyncStatus("Synchronisation en cours...");

        await syncPendingOperations(
            (operation) => processOfflineOperation(operation, snapshot),
            currentUser.uid,
            activeTenantId()
        );

        if (!sessionStillValid(snapshot)) {
            console.warn(
                "synchronizeOfflineData : session changée pendant la sync, " +
                "rechargement ignoré."
            );
            return;
        }

        await updatePendingStatus();

        // C6 : purge des opérations terminées UNIQUEMENT.
        // offline.js v5 supprime uniquement les opérations status === "completed".
        // Les opérations pending et failed sont conservées (diagnostic).
        // La purge est tentée APRÈS la vérification de session et après
        // updatePendingStatus, donc uniquement si la sync s'est bien passée
        // et que la session est toujours valide.
        try {
            await cleanCompletedOperations(
                currentUser.uid,
                activeTenantId()
            );
        } catch (purgeError) {
            // Non bloquant : la purge est un nettoyage, pas une condition
            // de succès de la synchronisation.
            console.warn("Purge des opérations terminées ignorée :", purgeError);
        }

        if (!sessionStillValid(snapshot)) {
            console.warn(
                "synchronizeOfflineData : session changée après purge, " +
                "rechargement ignoré."
            );
            return;
        }

        await loadAllData();
    } catch (error) {
        if (!sessionStillValid(snapshot)) {
            console.warn("synchronizeOfflineData : session changée, erreur ignorée.");
            return;
        }
        console.error("Erreur synchronisation :", error);
        showSyncStatus("Synchronisation incomplète.");
    }
}

async function updatePendingStatus() {
    if (applicationBlocked) return;
    if (!currentUser) return;

    const pending = await countPendingOperations(currentUser.uid, activeTenantId());
    const failed = await countFailedOperations(currentUser.uid, activeTenantId());

    if (pending > 0) {
        showSyncStatus(pending + " opération(s) en attente de synchronisation.");
    } else if (failed > 0) {
        showSyncStatus(failed + " opération(s) à vérifier.");
    } else {
        showSyncStatus(isOnline()
            ? "Connecté — synchronisation terminée"
            : "Hors connexion");
    }
}


// ======================================================
// 19. NAVIGATION — initialisée UNE SEULE FOIS au chargement
// ======================================================

function initializeNavigation() {
    document.querySelectorAll(".nav-button").forEach(button => {
        button.addEventListener("click", () => {
            const page = button.dataset.page;
            document.querySelectorAll(".page").forEach(section => {
                section.hidden = section.id !== page;
                section.classList.toggle("active", section.id === page);
            });
            document.querySelectorAll(".nav-button").forEach(nav => {
                nav.classList.toggle("active", nav === button);
            });
        });
    });

    document.querySelectorAll(".management-menu button").forEach(button => {
        button.addEventListener("click", async () => {
            const sectionId = button.dataset.section;
            document.querySelectorAll(".management-section").forEach(section => {
                section.hidden = section.id !== sectionId;
            });
            currentManagementSection = sectionId;
            await renderManagementSection(sectionId);
        });
    });
}

async function renderManagementSection(sectionId) {
    switch (sectionId) {
        case "suppliers-section": renderSuppliers(); break;
        case "purchases-section": renderPurchases(); break;
        case "expenses-section": renderExpenses(); break;
        case "losses-section": renderLosses(); break;
        case "cash-section": await renderCashClosures(); break;
        case "reports-section": renderReports(); break;
        case "users-section": await renderUsers(); break;
        case "backup-section": renderBackup(); break;
    }
}


// ======================================================
// 20. ACTIONS DES TABLEAUX — déléguées au document
// ======================================================

function initializeDelegatedActions() {
    document.addEventListener("click", async event => {
        const button = event.target.closest("[data-action]");
        if (!button) return;

        const action = button.dataset.action;
        const id = button.dataset.id;

        try {
            switch (action) {
                case "adjust-stock": await adjustProductStock(id); break;
                case "edit-product": await editProduct(id); break;
                case "delete-product": await removeProduct(id); break;
                case "delete-sale": await removeSale(id); break;
                case "customer-payment": await registerCustomerPayment(id); break;
                case "approve-user": await handleApproveUser(button); break;
                case "reject-user": await handleRejectUser(id); break;
            }
        } catch (error) {
            console.error(error);
            showMessage("Une erreur est survenue.");
        }
    });
}


// ======================================================
// 21. AFFICHAGE GLOBAL
// ======================================================

function renderEverything() {
    renderDashboard();
    renderProducts();
    renderSelects();
    renderSales();
    renderCustomers();
    renderSuppliers();
    renderPurchases();
    renderExpenses();
    renderLosses();
    renderReports();

    if (currentManagementSection === "cash-section") renderCashClosures();
    if (currentManagementSection === "users-section") renderUsers();
    if (currentManagementSection === "backup-section") renderBackup();
}


// ======================================================
// 22. FORMULAIRES STATIQUES — initialisés UNE SEULE FOIS
// ======================================================

function initializeStaticForms() {
    $("product-form")?.addEventListener("submit", handleProductForm);
    $("sale-form")?.addEventListener("submit", handleSaleForm);
    $("customer-form")?.addEventListener("submit", handleCustomerForm);
    $("sale-product")?.addEventListener("change", updateSalePrices);
}


// ======================================================
// 23. RÔLES ET AFFICHAGE
// ======================================================

function applyUserPermissions() {
    const usersButton = document.querySelector('[data-section="users-section"]');
    if (usersButton) usersButton.hidden = currentRole !== "admin";

    const backupButton = document.querySelector('[data-section="backup-section"]');
    if (backupButton) backupButton.hidden = currentRole !== "admin";
}


// ======================================================
// 24. ÉTAT APPLICATIF — RÉINITIALISATION
// ======================================================

function resetBusinessState() {
    currentUser = null;
    currentRole = null;
    products = [];
    customers = [];
    sales = [];
    suppliers = [];
    purchases = [];
    expenses = [];
    losses = [];
    customerPayments = [];
    stockMovements = [];
    financialSummary = {};
    loading = false;
    currentManagementSection = null;
}

function invalidateLoadSession() {
    loadSessionToken++;
}

function invalidateAuthSession() {
    authSessionToken++;
}

function resetApplicationOnLogout() {
    invalidateAuthSession();
    invalidateLoadSession();
    resetBusinessState();
    sessionUid = null;
    pendingSessionUid = null;
    applicationStarted = false;
    applicationBlocked = false;
    startAttemptInProgress = false;

    try { clearTenantContext(); }
    catch (error) { console.warn("clearTenantContext a échoué :", error); }

    try { offlineResetSession(); }
    catch (error) { console.warn("offlineResetSession a échoué :", error); }

    if (typeof connectionUnsubscribe === "function") {
        try { connectionUnsubscribe(); } catch (_) { /* noop */ }
        connectionUnsubscribe = null;
    }

    showSyncStatus("Déconnecté.");
}


// ======================================================
// 25. BLOCAGE EXPLICITE + STRATÉGIE DE RETRY (C3)
// ======================================================

function blockApplicationWithMessage(message) {
    applicationBlocked = true;

    showSyncStatus("Accès suspendu — vérification du dépôt impossible.");
    showMessage(message);

    const login = document.getElementById("login-screen");
    const app = document.getElementById("app-container");
    if (login) login.hidden = false;
    if (app) app.hidden = true;

    const authMessage = document.getElementById("login-message") ||
        document.getElementById("auth-message");
    if (authMessage) authMessage.textContent = message;
}

// C3 : tentative de reprise sans rechargement de page.
// Ne remet applicationBlocked à false QUE sous conditions strictes :
//   - un utilisateur est connecté,
//   - l'UID correspond à celui attendu (si fourni),
//   - le jeton d'auth n'a pas changé,
//   - aucun démarrage n'est déjà en cours,
//   - le cooldown est respecté.
// Retourne true si le retry a pu être tenté, false sinon.
function resetApplicationBlockedForRetry(expectedUid, expectedAuthToken) {
    if (!currentUser) return false;
    if (expectedUid && currentUser.uid !== expectedUid) return false;
    if (
        expectedAuthToken !== undefined &&
        authSessionToken !== expectedAuthToken
    ) {
        return false;
    }
    if (startAttemptInProgress) return false;
    if (Date.now() - lastStartAttemptAt < RETRY_COOLDOWN_MS) return false;

    applicationBlocked = false;
    return true;
}

// Fonction de retry exposée globalement pour un futur bouton UI
// ou une utilisation depuis la console. Ne force PAS un nouveau
// chargement si les conditions ne sont pas réunies.
window.retryApplicationStart = function (uid) {
    if (!currentUser) {
        console.warn("retryApplicationStart : aucun utilisateur connecté.");
        return false;
    }
    if (uid && currentUser.uid !== uid) {
        console.warn("retryApplicationStart : utilisateur différent.");
        return false;
    }
    if (!resetApplicationBlockedForRetry(uid, authSessionToken)) {
        console.warn("retryApplicationStart : conditions de retry non réunies.");
        return false;
    }

    const user = currentUser;
    const role = currentRole;
    return startApplication({
        detail: {
            user,
            role,
            isAdmin: role === "admin",
            accountMode: role === "admin" || role === "operator"
                ? ACCOUNT_MODES.LEGACY
                : ACCOUNT_MODES.TENANT
        }
    });
};


// ======================================================
// 26. DÉMARRAGE APRÈS AUTHENTIFICATION
// ======================================================

async function startApplication(event) {
    const user = event?.detail?.user;
    if (!user) return;

    // Verrou anti-concurrence (défense en profondeur).
    if (startAttemptInProgress) {
        console.warn("startApplication : démarrage déjà en cours, ignoré.");
        return;
    }

    // Événement répété pour le compte en cours de démarrage.
    if (pendingSessionUid === user.uid) {
        if (applicationStarted) return;
        return;
    }

    // Changement réel de compte.
    const previousUid = pendingSessionUid || sessionUid;
    if (previousUid && previousUid !== user.uid) {
        resetApplicationOnLogout();
    }

    // Marqueurs de session.
    invalidateAuthSession();
    const myAuthToken = authSessionToken;
    pendingSessionUid = user.uid;
    startAttemptInProgress = true;
    lastStartAttemptAt = Date.now();

    currentUser = user;
    currentRole = event.detail.role ||
        (event.detail.isAdmin ? "admin" : "operator");

    // C3 : un démarrage réussi lève applicationBlocked.
    applicationBlocked = false;

    applyUserPermissions();

    const profile = classifySessionProfile(event.detail);

    const stillMySession = () => {
        if (myAuthToken !== authSessionToken) return false;
        if (!currentUser || currentUser.uid !== user.uid) return false;
        if (pendingSessionUid !== user.uid) return false;
        return true;
    };

    try {
        // --- LEGACY ---
        if (profile === "LEGACY") {
            sessionUid = user.uid;
            applicationStarted = true;
            await loadAllData();
            if (!stillMySession()) return;
            await synchronizeOfflineData();
            return;
        }

        // --- TENANT ---
        if (profile === "TENANT") {
            const tenantAttempt = await tryLoadTenantContext(user);

            if (!stillMySession()) {
                console.warn(
                    "startApplication : session changée pendant " +
                    "tryLoadTenantContext, abandon."
                );
                return;
            }

            if (tenantAttempt.ok) {
                try {
                    setCurrentAccountMode(
                        ACCOUNT_MODES.TENANT,
                        tenantAttempt.context.role
                    );
                } catch (error) {
                    console.error("setCurrentAccountMode(TENANT) a échoué :", error);
                    blockApplicationWithMessage(
                        "Impossible d'activer le mode dépôt. Contactez l'administrateur."
                    );
                    return;
                }

                const tenantRole = tenantAttempt.context.role;
                if (tenantRole === "owner" || tenantRole === "employee") {
                    currentRole = tenantRole;
                    applyUserPermissions();
                } else {
                    console.error("Rôle tenant non reconnu :", tenantRole);
                    blockApplicationWithMessage(
                        "Rôle de dépôt non reconnu. Contactez l'administrateur."
                    );
                    return;
                }

                if (!stillMySession()) {
                    console.warn(
                        "startApplication : session changée après " +
                        "setCurrentAccountMode, abandon."
                    );
                    return;
                }

                sessionUid = user.uid;
                applicationStarted = true;
                await loadAllData();
                if (!stillMySession()) return;
                await synchronizeOfflineData();
                return;
            }

            // Échec TENANT : jamais de repli LEGACY.
            try { clearTenantContext(); } catch (_) { /* noop */ }

            console.error(
                "Échec de résolution du contexte dépôt :",
                tenantAttempt.code,
                tenantAttempt.original || tenantAttempt.message
            );

            blockApplicationWithMessage(
                tenantAttempt.message ||
                "Impossible de vérifier votre contexte de dépôt."
            );
            return;
        }

        // --- UNKNOWN ---
        console.error("Profil de session non classifiable :", event.detail);
        blockApplicationWithMessage(
            "Votre compte n'est pas reconnu par l'application. " +
            "Contactez l'administrateur."
        );
    } finally {
        startAttemptInProgress = false;
    }
}


// ======================================================
// 27. ÉVÉNEMENTS D'AUTHENTIFICATION
// ======================================================

window.addEventListener("sarah-auth-ready", (event) => {
    Promise.resolve()
        .then(() => startApplication(event))
        .catch(error => {
            console.error("Erreur inattendue dans startApplication :", error);
            blockApplicationWithMessage(
                "Erreur inattendue au démarrage. Réessayez avec " +
                "le bouton Réessayer ou rechargez la page."
            );
        });
});

window.addEventListener("sarah-auth-logged-out", () => {
    resetApplicationOnLogout();
});


// ======================================================
// 28. INITIALISATION AU CHARGEMENT DU MODULE
// ======================================================

initializeNavigation();
initializeStaticForms();
initializeDelegatedActions();

try {
    const unsubscribe = listenToConnection(online => {
        if (applicationBlocked) return;
        if (!currentUser) return;
        if (online) {
            showSyncStatus("Connexion rétablie.");
            synchronizeOfflineData();
        } else {
            showSyncStatus("Mode hors connexion.");
        }
    });
    if (typeof unsubscribe === "function") {
        connectionUnsubscribe = unsubscribe;
    }
} catch (error) {
    console.warn("listenToConnection a échoué :", error);
}

window.addEventListener("online", () => {
    if (applicationBlocked) return;
    if (!currentUser) return;
    synchronizeOfflineData();
});

console.log("Dépôt Sarah V2 — Application principale chargée (v7).");