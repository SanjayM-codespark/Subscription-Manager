"""Countries a plan can be priced in, with the currency each one uses."""


def _c(code, name, currency, calling):
    return {"code": code, "name": name, "currency": currency, "calling": calling}


COUNTRIES = [
    _c("IN", "India", "INR", "+91"), _c("US", "United States", "USD", "+1"), _c("GB", "United Kingdom", "GBP", "+44"),
    _c("AE", "United Arab Emirates", "AED", "+971"), _c("SA", "Saudi Arabia", "SAR", "+966"), _c("QA", "Qatar", "QAR", "+974"),
    _c("SG", "Singapore", "SGD", "+65"), _c("MY", "Malaysia", "MYR", "+60"), _c("TH", "Thailand", "THB", "+66"),
    _c("PH", "Philippines", "PHP", "+63"), _c("ID", "Indonesia", "IDR", "+62"), _c("VN", "Vietnam", "VND", "+84"),
    _c("HK", "Hong Kong", "HKD", "+852"), _c("JP", "Japan", "JPY", "+81"), _c("KR", "South Korea", "KRW", "+82"),
    _c("AU", "Australia", "AUD", "+61"), _c("NZ", "New Zealand", "NZD", "+64"), _c("CA", "Canada", "CAD", "+1"),
    _c("CH", "Switzerland", "CHF", "+41"), _c("SE", "Sweden", "SEK", "+46"), _c("NO", "Norway", "NOK", "+47"),
    _c("DK", "Denmark", "DKK", "+45"), _c("ZA", "South Africa", "ZAR", "+27"),
    _c("DE", "Germany", "EUR", "+49"), _c("FR", "France", "EUR", "+33"), _c("IT", "Italy", "EUR", "+39"),
    _c("ES", "Spain", "EUR", "+34"), _c("NL", "Netherlands", "EUR", "+31"), _c("BE", "Belgium", "EUR", "+32"),
    _c("AT", "Austria", "EUR", "+43"), _c("IE", "Ireland", "EUR", "+353"), _c("PT", "Portugal", "EUR", "+351"),
    _c("FI", "Finland", "EUR", "+358"),
]


def country_by_code(code):
    return next((c for c in COUNTRIES if c["code"] == code), None)
