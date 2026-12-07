const WHITELISTED_DOMAINS = [
  {
    id: "alkawsar",
    name: "মাসিক আলকাউসার",
    fullName: "মারকাযুদ দাওয়াহ আলইসলামিয়া ঢাকা (মাসিক আলকাউসার)",
    domain: "alkawsar.com",
    description: "মারকাযুদ দাওয়াহ আলইসলামিয়া ঢাকার গবেষণা ও ফাতওয়া বিভাগ",
  },
  {
    id: "darulifta-deoband",
    name: "দারুল উলূম দেওবন্দ",
    fullName: "দারুল উলূম দেওবন্দ (দারুল ইফতা)",
    domain: "darulifta-deoband.com",
    description: "ঐতিহাসিক দারুল উলূম দেওবন্দের আন্তর্জাতিক অনলাইন দারুল ইফতা",
  },
  {
    id: "ahlehaqmedia",
    name: "আহলে হক মিডিয়া",
    fullName: "আহলে হক মিডিয়া (মুফতি লুৎফুর রহমান ফরায়েজী)",
    domain: "ahlehaqmedia.com",
    description: "মুফতি লুৎফুর রহমান ফরায়েজী পরিচালিত নির্ভরযোগ্য ফতোয়া পোর্টাল",
  },
  {
    id: "fatwabd",
    name: "ফতোয়াবিডি",
    fullName: "ফতোয়াবিডি ডটকম",
    domain: "fatwabd.com",
    description: "উভয় বাংলার প্রখ্যাত মুফতিগণের ফতোয়ার সংকলন",
  },
  {
    id: "islamqa-org",
    name: "IslamQA (Hanafi)",
    fullName: "IslamQA Hanafi Fiqh Collection",
    domain: "islamqa.org",
    description: "হানাফি ফিকহের প্রামাণ্য আন্তর্জাতিক ফতোয়া সম্ভার",
  },
];

function isWhitelistedUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return false;
  try {
    const parsed = new URL(urlStr.trim());
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    return WHITELISTED_DOMAINS.some((w) => {
      const targetDomain = w.domain.toLowerCase().replace(/^www\./, "");
      return hostname === targetDomain || hostname.endsWith(`.${targetDomain}`);
    });
  } catch {
    return false;
  }
}

function getDomainInfo(urlStr) {
  if (!urlStr) return null;
  try {
    const parsed = new URL(urlStr.trim());
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    return (
      WHITELISTED_DOMAINS.find((w) => {
        const targetDomain = w.domain.toLowerCase().replace(/^www\./, "");
        return hostname === targetDomain || hostname.endsWith(`.${targetDomain}`);
      }) || null
    );
  } catch {
    return null;
  }
}

function getSiteQueryFilter() {
  return WHITELISTED_DOMAINS.map((w) => `site:${w.domain}`).join(" OR ");
}

module.exports = {
  WHITELISTED_DOMAINS,
  isWhitelistedUrl,
  getDomainInfo,
  getSiteQueryFilter,
};
