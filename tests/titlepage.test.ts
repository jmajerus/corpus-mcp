import { describe, expect, it } from "vitest";
import { mangledTitle, personName, scanTitlePage } from "../src/titlepage.js";

const page = (page_index: number, text: string, section_path: string | null = null) => ({ page_index, section_path, text });
const names = (r: ReturnType<typeof scanTitlePage>) => r.authors.map((a) => a.name);

describe("title-page scan", () => {
  it("reads a Packt book: the title page, its copyright page, and About the authors", () => {
    const r = scanTitlePage([
      page(0, "", "Cover"),
      page(1, "AWS Cloud Projects\n\nStrengthen your AWS skills through practical projects, from websites to advanced AI applications\n\nIvo Pinto\n\nPedro Santos", "Copyright and Credits"),
      page(2, "AWS Cloud Projects\n\nCopyright © 2024 Packt Publishing\n\nAll rights reserved.\n\nGroup Product Manager: Preet Ahuja\n\nTechnical Editor: Rajat Sharma\n\nFirst published: October 2024", "Copyright and Credits"),
      page(4, "Contributors\n\nAbout the authors\n\nIvo Pinto, CCIE No. 57162 (R&S, Security, and Data Center), CISSP, is a principal solutions architect.\n\nPedro Santos is a senior solutions architect.\n\nAbout the reviewers\n\nJane Reviewer is a cloud engineer.", "Contributors"),
    ], "awscloudprojects");
    expect(names(r)).toEqual(["Ivo Pinto", "Pedro Santos"]);
    expect(r.authors[0].sources).toEqual(["about", "title_page"]);
    expect(r.title).toEqual({ title: "AWS Cloud Projects", page: 2 });
  });

  it("splits names run together on the title page by what About the author says", () => {
    const r = scanTitlePage([
      page(1, "Mastering Rust Second Edition\n\nLearn about memory safety, type system, concurrency, and the new features of Rust 2018 edition\n\nRahul Sharma Vesa Kaihlavirta\n\nBIRMINGHAM - MUMBAI", "Title Page"),
      page(4, "Contributors\n\nAbout the author\n\nRahul Sharma is passionately curious about teaching programming.\n\nVesa Kaihlavirta has been programming since he was five.", "Contributors"),
    ], "MASTERING RUST SE");
    expect(names(r)).toEqual(["Rahul Sharma", "Vesa Kaihlavirta"]);
  });

  it("reads the names under the full title, after a series' list of its other books", () => {
    const title = "Anywhere-Anytime Signals and Systems Laboratory: From MATLAB to Smartphones, Third Edition";
    const r = scanTitlePage([
      page(1, "Anywhere-Anytime\nSignals and Systems Laboratory\nFrom MATLAB to Smartphones\nThird Edition"),
      // The series list names the earlier edition's authors under its (shorter) title: not this book's.
      page(4, "iv\nAnywhere-Anytime Signals and Systems Laboratory: from MATLAB to Smartphones\nNasser Kehtarnavaz and Fatemeh Saki\n2017\nAn Introduction to Kalman Filtering with MATLAB Examples\nNarayan Kovvali, Mahesh Banavar, and Andreas Spanias\n2013"),
      page(6, `Copyright © 2020 by Morgan & Claypool\nAll rights reserved.\n${title}\nNasser Kehtarnavaz, Fatemeh Saki, Adrian Duran, and Arian Azarang\nwww.morganclaypool.com`),
      page(7, "Anywhere-Anytime\nSignals and Systems Laboratory\nFrom MATLAB to Smartphones\nThird Edition\nNasser Kehtarnavaz, Fatemeh Saki, Adrian Duran, and Arian Azarang\nUniversity of Texas at Dallas\nSYNTHESIS LECTURES ON SIGNAL PROCESSING #18"),
    ], title);
    expect(names(r)).toEqual(["Nasser Kehtarnavaz", "Fatemeh Saki", "Adrian Duran", "Arian Azarang"]);
    expect(r.authors[0].sources).toEqual(["title_page"]);
  });

  it("leaves out a line under the title when any name in it can't be read", () => {
    const title = "Fundamentals of Electronics: Book 1 Electronic Devices and Circuit Applications";
    // The "Th" ligature has no text in this PDF, so "Thomas" is read as "omas".
    expect(names(scanTitlePage([page(10, `Copyright © 2014 by Morgan & Claypool\n${title}\nomas F. Schubert, Jr. and Ernest M. Kim`)], title))).toEqual([]);
    expect(names(scanTitlePage([page(10, "Arduino II\nSystems\nSteven F. Barrett\nUniversity of Wyoming, Laramie, WY")], "Arduino II: Systems"))).toEqual(["Steven F. Barrett"]);
  });

  it("takes an About-the-authors name only where a PDF paragraph starts, not a wrapped line's", () => {
    const r = scanTitlePage([page(4, [
      "Contributors", "", "About the authors", "",
      "Pranav Shukla is the founder and CEO of Valens DataLabs, a technologist, husband, and",
      "scalable, reactive, and data-driven applications using Java/Scala, the Hadoop ecosystem,",
      "Apache Spark, and NoSQL databases. Pranav founded Valens DataLabs with the vision of",
      "enjoys reading books, playing musical instruments, and playing tennis. ", "",
      "I would like to thank Parth Mistry, Gopal Ghanghar, and Krishna Meet. Special thanks to Alex Bolduc,",
      "Eddie Moojen, Wart Fransen, Vinod Patel, and Satyendra Bhatt for their help and",
      "support.", "",
      "Sharath Kumar M N did his master's in computer science at the University of Texas, Dallas,",
      "USA. He is currently working as a senior principal architect at Broadcom.",
    ].join("\n"))], "Learning Elastic Stack 7.0");
    expect(names(r)).toEqual(["Pranav Shukla", "Sharath Kumar M N"]);
  });

  it("carries an About section without section names onto one more page, not every page after it", () => {
    const r = scanTitlePage([
      page(5, "About the authors\n\nMario Döbler is a Ph.D. student.\n"),
      page(6, "Tim Großmann is a CS student.\n"),
      page(7, "Preface\n\nJupyter Notebook is a web application.\n"),
    ], "Data Visualization with Python");
    expect(names(r)).toEqual(["Mario Döbler", "Tim Großmann"]);
  });

  it("reads Packt's credits: an Authors line, or an Authors heading over a name a line", () => {
    expect(names(scanTitlePage([page(2, "Expert C++ Programming\nCopyright © 2018 Packt Publishing\nAuthors: Jeganathan Swaminathan, Maya Posch, Jacek Galowicz\nReviewer: Brandon James, Louis E. Mauget")], "Expert C++ Programming")))
      .toEqual(["Jeganathan Swaminathan", "Maya Posch", "Jacek Galowicz"]);
    expect(names(scanTitlePage([page(1, "R: Recipes for Analysis,\nVisualization and Machine Learning"), page(3, "Credits\nAuthors\nViswa Viswanathan\nShanthi Viswanathan \nYu-Wei, Chiu (David Chiu)\nReviewers\nKenneth D. Graves")], "R: Recipes")))
      .toEqual(["Viswa Viswanathan", "Shanthi Viswanathan", "David Chiu"]);
  });

  it("finds the printed title for one made from a publisher's download name", () => {
    expect(mangledTitle("9781789954050-DEPLOYMENT OF MICROSOFT AZURE CLOUD SOLUTIONS")).toBe(true);
    const pages = [
      page(1, "Learning Elastic Stack 7.0\nSecond Edition\nDistributed search, analytics, and visualization"),
      page(2, "Fundamentals of Electronics\nBook 2\nAmplifiers: Analysis and Design"),
      page(3, "Copyright\nFundamentals of Electronics: Book 2 Amplifiers: Analysis and Design\nThomas Kim"),
    ];
    expect(scanTitlePage(pages, "Learning Elastic Stack 70 Second Edition", { findTitle: true }).title?.title).toBe("Learning Elastic Stack 7.0 Second Edition");
    // A readable title asked about takes no longer line that merely starts the same way.
    expect(scanTitlePage(pages, "Learning Elastic Stack", { findTitle: true }).title).toBeNull();
    // A title on one line beats the same title joined from several.
    expect(scanTitlePage(pages, "fundamentalsofelectronics book2amplifiers analysisanddesign", { findTitle: true }).title?.title)
      .toBe("Fundamentals of Electronics: Book 2 Amplifiers: Analysis and Design");
  });

  it("never takes a run-together line as one person", () => {
    const r = scanTitlePage([page(1, "Mastering Rust\n\nRahul Sharma Vesa Kaihlavirta", "Title Page")], "Mastering Rust");
    expect(names(r)).toEqual([]);
  });

  it("reads by-lines and copyright holders, never publishers or a part's holder", () => {
    expect(names(scanTitlePage([page(1, "THE ELEMENTS OF STYLE\n\nBY WILLIAM STRUNK, Jr.\n\nCOPYRIGHT, 1918, 1919, BY\n\nWILLIAM STRUNK, JR.\n\nCOPYRIGHT, 1920, BY HARCOURT, BRACE AND HOWE, INC.")], "The Elements of Style")))
      .toEqual(["William Strunk, Jr."]);
    expect(names(scanTitlePage([page(5, "Copyright 2016 by Kelly Oliver\n\nAll rights reserved.")], "Carceral Humanitarianism"))).toEqual(["Kelly Oliver"]);
    expect(names(scanTitlePage([page(1, "ISBN 978-1-4842-7204-6\n\n© Kit Eason 2022\n\nThis work is subject to copyright. All rights are reserved by the Publisher.")], "Stylish F# 6"))).toEqual(["Kit Eason"]);
    expect(names(scanTitlePage([page(1, "© Shashank Mohan Jain 2020, 2023")], "Linux Containers"))).toEqual(["Shashank Mohan Jain"]);
    expect(names(scanTitlePage([page(1, "Copyright © 2021 The Pragmatic Programmers, LLC.\n\nCopyright © 2024 Packt Publishing")], "Intuitive Python"))).toEqual([]);
    expect(names(scanTitlePage([page(1, "Translation, preface, and notes copyright © 1998 by Martin Chalmers")], "I Will Bear Witness"))).toEqual([]);
  });

  it("finds no person in an organisation's report", () => {
    expect(names(scanTitlePage([page(3, "DIAGNOSTIC AND STATISTICAL\n\nMANUAL OF MENTAL DISORDERS\n\nFIFTH EDITION TEXT REVISION\n\nDSM-5-TR™", "Cover Page"),
      page(4, "American Psychiatric Association\n\nDSM-5-TR\n\nOfficers 2021–2022\n\nPRESIDENT VIVIAN B. PENDER, M.D.", "Cover Page")], "Diagnostic and Statistical Manual"))).toEqual([]);
  });

  it("tells a file name from a title", () => {
    for (const t of ["awscloudprojects", "masteringgo fourthedition", "Book-layout1.indd", "Microsoft Word - LesterBook.doc", "B40332_Building Claude Skills", "c13andnet9 moderncross-platformdevelopment"]) expect(mangledTitle(t), t).toBe(true);
    for (const t of ["The Elements of Style", "MASTERING RUST SE", "Scala: Guide for Data Science Professionals", "Data Fluency"]) expect(mangledTitle(t), t).toBe(false);
  });

  it("matches a squashed title, edition and all", () => {
    expect(scanTitlePage([page(1, "Microsoft Power BI Cookbook Third Edition\n\nConvert raw data\n\nGreg Deckler\n\nBrett Powell", "Cover")], "microsoftpowerbicookbook 3rd edition").title?.title)
      .toBe("Microsoft Power BI Cookbook Third Edition");
    expect(scanTitlePage([page(1, "Mastering Go\n\nFourth Edition")], "masteringgo fourthedition").title?.title).toBe("Mastering Go Fourth Edition");
  });

  it("takes no journal after a © in a reference list for a copyright holder", () => {
    const cited = (text: string) => names(scanTitlePage([page(199, text)], "Functional Diseases of the Esophagus"));
    expect(cited("Yadlapati R, Kahrilas PJ, et al. Esophageal motility disorders: Chicago\nclassification version 4.0©. Neurogastroenterol Motil. 2021;33(1):e14058.")).toEqual([]);
    expect(cited("classification version 4.0©. Neurogastroenterol Motil.\n2021;33(1):e14058.")).toEqual([]);
    expect(cited("version 4.0©. Neurogastroenterol Motil. 2021 Jan;33:12-20.")).toEqual([]);
    // A holder with several years is still a holder.
    expect(cited("© 2019; 2021 Kelly Oliver")).toEqual(["Kelly Oliver"]);
  });

  it("keeps a company's suffix with it, so a publisher holding the copyright is no author", () => {
    expect(names(scanTitlePage([page(1, "Copyright © 1962 by Alfred A. Knopf, Inc.")], "A Book"))).toEqual([]);
  });

  it("takes only the authors named in a rights notice", () => {
    const act = "has been asserted in accordance with sections 77 and 78 of the Copyright, Designs and Patents Act 1988.";
    const series = page(1, "Edited by Rory Cox and Faye Donnelly");
    const read = (text: string) => scanTitlePage([series, page(4, text)], "The Conflict and War Crimes");
    const r = read(`© 2025 Pilecki Institute\n\nThe right of Patrycja Grzebyk and Dominika\nUczkiewicz to be identified as the authors of the editorial material, and of the authors for their individual chapters, ${act}`);
    expect(names(r)).toEqual(["Patrycja Grzebyk", "Dominika Uczkiewicz"]);
    expect(r.authors[0].sources).toContain("asserted");
    expect(names(read(`The rights of Kati Hannken-\nIlljes, and Menno H. Reijven to be identified as editors of this work ${act}`))).toEqual(["Kati Hannken-Illjes", "Menno H. Reijven"]);
    // No names, or the author of only a part: the other names stand, but never the act.
    const others = ["Rory Cox", "Faye Donnelly"];
    expect(names(read(`The right of the editors to be identified as the authors of the editorial material ${act}`))).toEqual(others);
    expect(names(read(`The right of Jane Smith to be identified as the author of the introduction ${act}`))).toEqual(others);
    expect(names(read(`The right of Jane Smith to be identified as the author of an introduction ${act}`))).toEqual(others);
    expect(names(read(`The right of Jane Smith to be identified as the author of a translation ${act}`))).toEqual(others);
    for (const part of ["the epilogue", "the dedication", "the index", "this bibliography", "Chapter 3"]) {
      expect(names(read(`The right of Jane Smith to be identified as the author of ${part} ${act}`))).toEqual(others);
    }
    for (const whole of ["", " of this work", " of the Work", " of this book", " of the editorial matter", "/editor of this work"]) {
      expect(names(read(`The right of Jane Smith to be identified as the author${whole} ${act}`))).toEqual(["Jane Smith"]);
    }
    // A name that can't be read leaves the whole notice out, and any other notice with it.
    const smith = `The right of Jane Smith to be identified as the author of this work ${act}`;
    expect(names(read(`The right of Jane Smith and the Institute of 1955 to be identified as the authors of this work ${act}`))).toEqual(others);
    const two = read(`${smith}\n\nThe right of the editors to be identified as the editors of this work ${act}`);
    expect(names(two)).toEqual(others);
    expect(two.authors.flatMap((a) => a.sources)).not.toContain("asserted");
    expect(names(read("Asserted under the Copyright, Design & Patents Act 1988.\n© 2020 Jane Smith")).sort()).toEqual([...others, "Jane Smith"].sort());
  });

  it("keeps a rights notice's authors when the title page gives many names on lines of their own", () => {
    const people = ["Ann Archer", "Ben Baker", "Cal Carter", "Dee Draper", "Eve Eaton", "Fay Fisher", "Gus Glover", "Hal Hunter"];
    const title = page(1, `The Conflict\n${people.join("\n")}\n${["Key Points", "Covalent Bonds", "Main Ideas", "Next Steps", "Open Doors", "Past Lives", "Quick Wins"].join("\n")}`, "Title Page");
    const notice = page(4, `The right of\n${people.slice(0, -1).join(",\n")} and\n${people.at(-1)}\nto be identified as the authors of this work has been asserted.`);
    expect(names(scanTitlePage([title, notice], "The Conflict"))).toEqual(people);
  });

  it("tells apart names in any script", () => {
    const r = scanTitlePage([page(3, "Об авторах\n\nAbout the authors\n\nИван Иванов is a historian.\n\nАнна Петрова is a linguist.", "Contributors")], "Книга");
    expect(names(r)).toEqual(["Иван Иванов", "Анна Петрова"]);
  });

  it("reads an About the authors section onto the next page, up to the reviewers", () => {
    const r = scanTitlePage([
      page(4, "About the authors\n\nAda Lovelace is a mathematician.", "Contributors"),
      page(5, "Charles Babbage is an engineer.\n\nAbout the reviewers\n\nGrace Hopper is a reviewer.", "Contributors"),
      page(6, "Alan Turing is in chapter one.", "Chapter 1"),
    ], "Engines");
    expect(names(r)).toEqual(["Ada Lovelace", "Charles Babbage"]);
  });

  it("prefers the page marked Title Page to a cover that carries only the title", () => {
    const r = scanTitlePage([page(0, "AWS Cloud Projects", "Cover"), page(1, "AWS Cloud Projects\n\nIvo Pinto\n\nPedro Santos", "Title Page")], "AWS Cloud Projects");
    expect(names(r)).toEqual(["Ivo Pinto", "Pedro Santos"]);
  });

  it("tidies names", () => {
    expect(personName("Dr. Jane Q. Public")).toBe("Jane Q. Public");
    expect(personName("Ludwig van Beethoven")).toBe("Ludwig van Beethoven");
    expect(personName("Greg")).toBeNull();
    expect(personName("Packt Publishing")).toBeNull();
  });
});

it("reads a logical title run instead of mistaking a later product name for an author", () => {
  const result = scanTitlePage([
    page(0, "[]"), page(1, "ASP.NET Core 9 Web API Cookbook"), page(2, "Over 60 hands-on recipes"),
    page(3, "Luke Avedon"), page(4, "Garry Cabrera"),
    page(5, "Copyright © 2025 Packt Publishing", "Copyright"),
    page(36, "About the authors", "Contributors"), page(37, "Luke Avedon is a developer.", "Contributors"), page(38, "Garry Cabrera has seven years of experience.", "Contributors"),
    page(65, "Docker Desktop\nInstallation", "Getting Started"),
  ], "ASP.NET Core 9 Web API Cookbook");
  expect(names(result)).toEqual(["Luke Avedon", "Garry Cabrera"]);
  expect(result.authors.every(a => a.sources.includes("title_page"))).toBe(true);
});

it("recovers the full title with its leading article rather than a later partial mention", () => {
  const result = scanTitlePage([page(1, "The Kubernetes Bible\nSecond Edition\nGineesh Madapparambath\nRuss McKendrick"),page(6, "“Kubernetes.”")], "kubernetesbible");
  expect(result.title).toEqual({ title: "The Kubernetes Bible", page: 2 });
});

it("keeps leading articles when the filename contains them", () => {
  expect(scanTitlePage([page(1,"The Kubernetes Bible\nSecond Edition")],"thekubernetesbible").title?.title).toBe("The Kubernetes Bible");
});

it("keeps an explicitly marked title page over an earlier matching fallback", () => {
 const result=scanTitlePage([
  page(0,"A Formal Title\nEarly Noise"),
  page(40,"A Formal Title\nActual Writer","Title Page"),
 ],"A Formal Title");
 expect(names(result)).toEqual(["Actual Writer"]);
});
it("collects separate authors after a two-line initial title block", () => {
 const result=scanTitlePage([
  page(0,"A Formal Title\nA subtitle about reliable systems"),
  page(1,"Ada Lovelace"),page(2,"Grace Hopper"),
  page(3,"Copyright 2024 Packt Publishing","Copyright"),
 ],"A Formal Title");
 expect(names(result)).toEqual(["Ada Lovelace","Grace Hopper"]);
});

it("takes no names from a 'title page' that is really a chapter of headings", () => {
  const result = scanTitlePage([
    page(0, "General Chemistry\nKey Points\nDescribing Atoms\nElectron Energy Levels\nPotential Energy\nChemical Bonds\nCovalent Bonds\nIonic Bonds\nFrederick Sanger"),
  ], "Human Physiology");
  expect(names(result)).toEqual([]);
});
