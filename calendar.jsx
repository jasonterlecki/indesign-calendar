﻿/*
    Calendar Generator.jsx — InDesign ExtendScript (CS5.5+)

    Features:
      • New document every run (size/orientation from dialog)
      • 1 or 2 pages per month (image + calendar)
      • Page sizes: Letter, A4, A3, or Custom (points)
      • Margins & Bleed (CS5.5-safe)
      • Week start: Sunday or Monday
      • Day-name format: Short or Full; alignment Left/Center
      • Paragraph Styles: TitleSingle, TitleYear, TitleMonth, WeekdayLabel, DayNumber, HolidayName, SpecialName
      • Title colors: Fill + Font (Single), and Fill + Font for Year/Month when Split
      • Day-name font color
      • Text color for Day Numbers + Holiday/Special labels (same)
      • Cell colors with tints: Weekday/Saturday/Sunday/Holiday/Special (Holiday/Special override)
      • Grid color includes White; custom CMYK; stroke thickness
      • Holidays: None / US Federal / Select CSV
      • Special Dates: None / Select CSV
      • Titles & day-name bars vertically centered; grid drawn on top of cell fills
      • Robust CSV parsing + counts alert after loading
      • Optional DEBUG corner marker in cells with Holiday/Special

    CSV format (UTF-8, no header required):
      YYYY-MM-DD,Event name
*/

(function(){
    // ---------- DEBUG ----------
    var DEBUG_MARK = false; // set true to draw a small triangle in matched cells (holiday/special)

    // ---------- Utilities ----------
    function monthName(i){ return ["January","February","March","April","May","June","July","August","September","October","November","December"][i]; }
    function pad2(n){ return (n<10?"0":"")+n; }
    function dateKey(y,m,d){ return y+"-"+pad2(m+1)+"-"+pad2(d); }
    function isLeap(y){ return (y%4===0 && y%100!==0) || (y%400===0); }
    function daysInMonth(y,m){ var d=[31,(isLeap(y)?29:28),31,30,31,30,31,31,30,31,30,31]; return d[m]; }
    function n(v){ v = Number(v); return isFinite(v) ? v : 0; }
    function clamp(v,lo,hi){ return Math.max(lo, Math.min(hi, v)); }

    // Color helpers
    function makeCMYK(doc, name, c,m,y,k){
        try { var s = doc.colors.itemByName(name); if (s.isValid) return s; } catch(e){}
        return doc.colors.add({name:name, space:ColorSpace.CMYK, model:ColorModel.PROCESS, colorValue:[c,m,y,k]});
    }
    function makeRGB(doc, name, r,g,b){
        try { var s = doc.colors.itemByName(name); if (s.isValid) return s; } catch(e){}
        return doc.colors.add({name:name, space:ColorSpace.RGB, model:ColorModel.PROCESS, colorValue:[r,g,b]});
    }
    function ensureBlack(doc){ try { return doc.swatches.itemByName("Black"); } catch(e){ return doc.swatches[doc.swatches.length-1]; } }

    function lightenCMYK(doc, baseName, c,m,y,k, tintPercent){
        // tintPercent 0..100 -> higher is lighter
        var t = Math.max(0, Math.min(100, tintPercent)) / 100.0;
        var nc = Math.max(0, c*(1-t)), nm = Math.max(0, m*(1-t)), ny = Math.max(0, y*(1-t)), nk = Math.max(0, k*(1-t));
        return makeCMYK(doc, baseName, nc,nm,ny,nk);
    }

    var PRESET_CMYK = {
        "Red":[0,90,80,0],
        "Blue":[85,50,0,0],
        "Teal":[78,10,45,0],
        "Green":[70,0,80,0],
        "Purple":[65,90,0,0],
        "Orange":[0,60,95,0],
        "Gray":[0,0,0,60],
        "Black":[0,0,0,100],
        "White":[0,0,0,0] // for grid or titles if desired
    };

    // US Federal holidays (observed rules)
    function usFederalHolidays(year){
        function nthWeekdayOfMonth(n, weekday, month){ var d = new Date(year, month, 1), w = d.getDay(); var offset = (7 + weekday - w) % 7; return new Date(year, month, 1 + offset + 7*(n-1)); }
        function lastWeekdayOfMonth(weekday, month){ var d = new Date(year, month+1, 0), w = d.getDay(); var offset = (7 + w - weekday) % 7; return new Date(year, month+1, 0 - offset); }
        function observed(d){ var w = d.getDay(), dd = new Date(d.getTime()); if (w===6) dd.setDate(dd.getDate()-1); else if (w===0) dd.setDate(dd.getDate()+1); return dd; }
        function add(map, name, date, useObserved){ var obs = useObserved ? observed(date) : date; var key = obs.getFullYear()+"-"+pad2(obs.getMonth()+1)+"-"+pad2(obs.getDate()); map[key] = name; }
        var map = {};
        add(map,"New Year's Day", new Date(year,0,1), true);
        add(map,"Martin Luther King Jr. Day", nthWeekdayOfMonth(3,1,0), false);
        add(map,"Washington's Birthday",       nthWeekdayOfMonth(3,1,1), false);
        add(map,"Memorial Day",                lastWeekdayOfMonth(1,4),  false);
        add(map,"Juneteenth National Independence Day", new Date(year,5,19), true);
        add(map,"Independence Day", new Date(year,6,4), true);
        add(map,"Labor Day",                   nthWeekdayOfMonth(1,1,8), false);
        add(map,"Columbus Day",                nthWeekdayOfMonth(2,1,9), false);
        add(map,"Veterans Day", new Date(year,10,11), true);
        add(map,"Thanksgiving Day",            nthWeekdayOfMonth(4,4,10),false);
        add(map,"Christmas Day", new Date(year,11,25), true);
        return map;
    }

    // Robust CSV reader (trims BOM/quotes/spaces, skips headers, validates ISO date)
    function readCSVMap(prompt){
        var f = File.openDialog(prompt, "*.csv");
        if (!f) return {};
        var map = {};
        if (!f.open("r")) return map;

        function clean(s){
            if (!s) return "";
            s = s.replace(/^\uFEFF/, "").replace(/^\s+|\s+$/g, ""); // strip BOM + trim
            if (s.charAt(0) === '"' && s.charAt(s.length-1) === '"') s = s.substring(1, s.length-1);
            return s;
        }

        while (!f.eof) {
            var line = f.readln();
            if (!line) continue;
            var parts = line.split(",");
            if (parts.length < 2) continue;

            var rawDate = clean(parts[0]);
            var name    = clean(parts.slice(1).join(",")); // allow commas in name

            // Skip header or bad rows (require YYYY-MM-DD)
            if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;

            map[rawDate] = name;
        }
        f.close();
        return map;
    }

    // ---------- Dialog ----------
    var dlg = app.dialogs.add({name:"Calendar Generator", canCancel:true});
    function GrayIndex(){ return 6; }

    var pageSizes = ["Letter (8.5×11 in)","A4 (210×297 mm)","A3 (297×420 mm)","Custom (points)"];
    var colorChoices = ["Red","Blue","Teal","Green","Purple","Orange","Gray","Black","White","Custom (CMYK)"];

    var fontsList = (function(){
        var arr = [];
        try { var f = app.fonts.everyItem().getElements(); for (var i=0;i<f.length;i++) arr.push(f[i].name); }
        catch(e){ arr = ["Minion Pro","Myriad Pro"]; }
        return arr;
    })();

    with (dlg.dialogColumns.add()) {
        // Range
        with (dialogRows.add()) { staticTexts.add({staticLabel:"Start Month:"});
            var startMonthDrop = dropdowns.add({stringList:["January","February","March","April","May","June","July","August","September","October","November","December"], selectedIndex:0}); }
        with (dialogRows.add()) { staticTexts.add({staticLabel:"End Month:"});
            var endMonthDrop   = dropdowns.add({stringList:["January","February","March","April","May","June","July","August","September","October","November","December"], selectedIndex:11}); }
        with (dialogRows.add()) { staticTexts.add({staticLabel:"Year:"});
            var yearBox = integerEditboxes.add({editValue:(new Date()).getFullYear()}); }

        // Layout & Titles
        with (enablingGroups.add({staticLabel:"Layout & Titles", checkedState:true})) {
            with (dialogColumns.add()) {
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Pages per Month:"});
                    var ppmDrop = dropdowns.add({stringList:["1 (Calendar Only)","2 (Image + Calendar)"], selectedIndex:0}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Week Starts On:"});
                    var weekStartDrop = dropdowns.add({stringList:["Sunday","Monday"], selectedIndex:0}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Day Name Format:"});
                    var dayNameFormatDrop = dropdowns.add({stringList:["Short (Sun, Mon, …)","Full (Sunday, Monday, …)"], selectedIndex:0}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Day Name Alignment:"});
                    var dayNameAlignDrop = dropdowns.add({stringList:["Left","Center"], selectedIndex:1}); } // Center default
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Title Style:"});
                    var titleStyleDrop = dropdowns.add({stringList:["Single (Centered Month Year)","Split Blocks (YEAR left / MONTH right)"], selectedIndex:0}); }
            }

            // Title colors (fills + fonts)
            with (dialogColumns.add()) {
                staticTexts.add({staticLabel:"— Title Colors —"});
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Single Title FILL:"});
                    var titleSingleFillDrop = dropdowns.add({stringList:colorChoices, selectedIndex:GrayIndex()}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Single Title FONT:"});
                    var titleSingleFontDrop = dropdowns.add({stringList:colorChoices, selectedIndex:8}); } // White

                with (dialogRows.add()) { staticTexts.add({staticLabel:"Year FILL (split):"});   var titleYearFillDrop = dropdowns.add({stringList:colorChoices, selectedIndex:5}); } // Orange
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Year FONT (split):"});   var titleYearFontDrop = dropdowns.add({stringList:colorChoices, selectedIndex:8}); } // White
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Month FILL (split):"});  var titleMonthFillDrop = dropdowns.add({stringList:colorChoices, selectedIndex:0}); } // Red
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Month FONT (split):"});  var titleMonthFontDrop = dropdowns.add({stringList:colorChoices, selectedIndex:8}); } // White
            }
        }

        // Page setup
        with (enablingGroups.add({staticLabel:"Page Setup", checkedState:true})) {
            with (dialogColumns.add()) {
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Page Size:"});
                    var sizeDrop = dropdowns.add({stringList:pageSizes, selectedIndex:0}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Orientation:"});
                    var orientDrop = dropdowns.add({stringList:["Portrait","Landscape"], selectedIndex:0}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Margins (pt):  Top / Inside / Bottom / Outside"});
                    var marginTop    = measurementEditboxes.add({editValue:36, editUnits:MeasurementUnits.POINTS});
                    var marginInside = measurementEditboxes.add({editValue:36, editUnits:MeasurementUnits.POINTS});
                    var marginBottom = measurementEditboxes.add({editValue:36, editUnits:MeasurementUnits.POINTS});
                    var marginOutside= measurementEditboxes.add({editValue:36, editUnits:MeasurementUnits.POINTS}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Bleed (pt):"});
                    var bleedBox = measurementEditboxes.add({editValue:0, editUnits:MeasurementUnits.POINTS}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Custom Size (pt):  Width × Height"});
                    var customW = measurementEditboxes.add({editValue:612, editUnits:MeasurementUnits.POINTS});
                    var customH = measurementEditboxes.add({editValue:792, editUnits:MeasurementUnits.POINTS}); }
            }
        }

        // Typography & Colors
        with (enablingGroups.add({staticLabel:"Typography & Colors", checkedState:true})) {
            with (dialogColumns.add()) {
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Base Font:"});
                    var fontDrop = dropdowns.add({stringList:fontsList, selectedIndex:0}); }

                // Day-name + text colors
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Day-Name FONT Color:"});
                    var dayNameFontDrop = dropdowns.add({stringList:colorChoices, selectedIndex:7}); } // Black
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Text Color (Day Numbers + Holiday/Special labels):"}); 
                    var dnTextDrop = dropdowns.add({stringList:colorChoices, selectedIndex:7}); } // Black
            }

            with (dialogColumns.add()) {
                staticTexts.add({staticLabel:"— Cell Colors (with Tint for fills) —"});
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Weekday Color:"});
                    var weekdayColorDrop = dropdowns.add({stringList:colorChoices, selectedIndex:6}); // Gray
                    var weekdayTint = realEditboxes.add({editValue:85}); staticTexts.add({staticLabel:"Tint %"}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Saturday Color:"});
                    var saturdayColorDrop = dropdowns.add({stringList:colorChoices, selectedIndex:5}); // Orange
                    var saturdayTint = realEditboxes.add({editValue:85}); staticTexts.add({staticLabel:"Tint %"}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Sunday Color:"});
                    var sundayColorDrop = dropdowns.add({stringList:colorChoices, selectedIndex:0}); // Red
                    var sundayTint = realEditboxes.add({editValue:90}); staticTexts.add({staticLabel:"Tint %"}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Holiday Color:"});
                    var holidayColorDrop = dropdowns.add({stringList:colorChoices, selectedIndex:0});
                    var holidayTint = realEditboxes.add({editValue:0}); staticTexts.add({staticLabel:"Tint %"}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Special Day Color:"});
                    var specialColorDrop = dropdowns.add({stringList:colorChoices, selectedIndex:2}); // Teal
                    var specialTint = realEditboxes.add({editValue:20}); staticTexts.add({staticLabel:"Tint %"}); }
            }

            with (dialogColumns.add()) {
                staticTexts.add({staticLabel:"— Grid —"});
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Grid Color:"});
                    var gridColorDrop = dropdowns.add({stringList:["Gray","Black","White","Custom (CMYK)"], selectedIndex:1});
                    staticTexts.add({staticLabel:"Grid Stroke (pt):"});
                    var gridStroke = realEditboxes.add({editValue:1.5}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Custom CMYK (0–100)  C / M / Y / K"});
                    var cC = realEditboxes.add({editValue:0});
                    var cM = realEditboxes.add({editValue:90});
                    var cY = realEditboxes.add({editValue:80});
                    var cK = realEditboxes.add({editValue:0}); }
            }
        }

        // Holidays & Special Dates (CSV pickers or US Federal)
        with (enablingGroups.add({staticLabel:"Dates", checkedState:true})) {
            with (dialogColumns.add()) {
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Holidays:"});
                    var holidayDrop = dropdowns.add({stringList:["None","US Federal","Select CSV…"], selectedIndex:1}); }
                with (dialogRows.add()) { staticTexts.add({staticLabel:"Special Dates:"});
                    var specialDrop = dropdowns.add({stringList:["None","Select CSV…"], selectedIndex:0}); }
            }
        }
    }

    if (!dlg.show()) { dlg.destroy(); return; } // canceled

    // ---------- Pull dialog values ----------
    var year = yearBox.editValue|0;
    var mStart = startMonthDrop.selectedIndex;
    var mEnd   = endMonthDrop.selectedIndex;
    var pagesPerMonth = (ppmDrop.selectedIndex===0) ? 1 : 2;
    var weekStartsOnMonday = (weekStartDrop.selectedIndex===1);
    var dayNameFull = (dayNameFormatDrop.selectedIndex===1);
    var dayNameCentered = (dayNameAlignDrop.selectedIndex===1);
    var titleStyleSplit = (titleStyleDrop.selectedIndex===1);

    // Page size & orientation
    var pageW, pageH, sizeSel = sizeDrop.selectedIndex;
    if (sizeSel === 0) { pageW=612; pageH=792; }            // Letter
    else if (sizeSel === 1) { pageW=595.276; pageH=841.89; } // A4
    else if (sizeSel === 2) { pageW=841.89; pageH=1190.551; }// A3
    else { pageW=customW.editValue; pageH=customH.editValue; }
    var landscape = (orientDrop.selectedIndex===1);
    if (landscape){ var tmp=pageW; pageW=pageH; pageH=tmp; }

    var mt = n(marginTop.editValue), mi=n(marginInside.editValue),
        mb = n(marginBottom.editValue), mo=n(marginOutside.editValue);
    var bleed = n(bleedBox.editValue);
    var gridStrokePt = n(gridStroke.editValue);
    var fontName = fontsList[fontDrop.selectedIndex];

    // ---------- Create NEW document ----------
    var doc = app.documents.add();
    doc.viewPreferences.horizontalMeasurementUnits = MeasurementUnits.POINTS;
    doc.viewPreferences.verticalMeasurementUnits   = MeasurementUnits.POINTS;
    doc.documentPreferences.facingPages = (pagesPerMonth===2);
    doc.documentPreferences.pageWidth   = pageW;
    doc.documentPreferences.pageHeight  = pageH;
    doc.documentPreferences.pageOrientation = landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT;
    doc.documentPreferences.documentBleedTopOffset = bleed;
    doc.documentPreferences.documentBleedInsideOrLeftOffset = bleed;
    doc.documentPreferences.documentBleedBottomOffset = bleed;
    doc.documentPreferences.documentBleedOutsideOrRightOffset = bleed;

    var maxVert = Math.max(0, (pageH-6)/2), maxHorz = Math.max(0, (pageW-6)/2);
    mt = clamp(mt,0,maxVert); mb = clamp(mb,0,maxVert); mi = clamp(mi,0,maxHorz); mo = clamp(mo,0,maxHorz);

    var master = doc.masterSpreads[0];
    for (var mp=0; mp<master.pages.length; mp++){
        master.pages[mp].marginPreferences.properties = { top:mt, bottom:mb, left:mi, right:mo, columnCount:1, columnGutter:12 };
    }
    try{ doc.marginPreferences.properties = { top:mt,bottom:mb,left:mi,right:mo,columnCount:1,columnGutter:12 }; }catch(e){}
    function applyMarginsToPage(pg){ pg.marginPreferences.properties = { top:mt, bottom:mb, left:mi, right:mo, columnCount:1, columnGutter:12 }; }
    if (doc.pages.length>0) applyMarginsToPage(doc.pages[0]);

    // ---------- Swatches ----------
    function cmykFromChoice(choiceIndex){
        var name = colorChoices[choiceIndex];
        if (name==="Custom (CMYK)") return [n(cC.editValue), n(cM.editValue), n(cY.editValue), n(cK.editValue)];
        var v = PRESET_CMYK[name]; return v ? [v[0],v[1],v[2],v[3]] : [0,0,0,100];
    }
    // Title fills + fonts
    var tSF = cmykFromChoice(titleSingleFillDrop.selectedIndex);
    var tSFO = cmykFromChoice(titleSingleFontDrop.selectedIndex);
    var tYF = cmykFromChoice(titleYearFillDrop.selectedIndex);
    var tYFO = cmykFromChoice(titleYearFontDrop.selectedIndex);
    var tMF = cmykFromChoice(titleMonthFillDrop.selectedIndex);
    var tMFO = cmykFromChoice(titleMonthFontDrop.selectedIndex);

    var titleSingleFill = makeCMYK(doc, "TitleSingleFill", tSF[0],tSF[1],tSF[2],tSF[3]);
    var titleSingleFont = makeCMYK(doc, "TitleSingleFont", tSFO[0],tSFO[1],tSFO[2],tSFO[3]);
    var titleYearFill   = makeCMYK(doc, "TitleYearFill",   tYF[0],tYF[1],tYF[2],tYF[3]);
    var titleYearFont   = makeCMYK(doc, "TitleYearFont",   tYFO[0],tYFO[1],tYFO[2],tYFO[3]);
    var titleMonthFill  = makeCMYK(doc, "TitleMonthFill",  tMF[0],tMF[1],tMF[2],tMF[3]);
    var titleMonthFont  = makeCMYK(doc, "TitleMonthFont",  tMFO[0],tMFO[1],tMFO[2],tMFO[3]);

    // Day-name font & unified text color
    var dNFO = cmykFromChoice(dayNameFontDrop.selectedIndex);
    var tXO  = cmykFromChoice(dnTextDrop.selectedIndex);
    var dayNameFontSw = makeCMYK(doc, "DayNameFont", dNFO[0],dNFO[1],dNFO[2],dNFO[3]);
    var textSw        = makeCMYK(doc, "TextSwatch",  tXO[0], tXO[1], tXO[2], tXO[3]);

    // Cell color pairs (full + tint)
    function makePair(prefix, choiceIndex, tintPct){
        var c = cmykFromChoice(choiceIndex);
        var full = makeCMYK(doc, prefix+"Full", c[0],c[1],c[2],c[3]);
        var tint = lightenCMYK(doc, prefix+"Tint", c[0],c[1],c[2],c[3], tintPct);
        return {full:full, tint:tint};
    }
    var weekdaySw  = makePair("Weekday",  weekdayColorDrop.selectedIndex,  n(weekdayTint.editValue));
    var saturdaySw = makePair("Saturday", saturdayColorDrop.selectedIndex, n(saturdayTint.editValue));
    var sundaySw   = makePair("Sunday",   sundayColorDrop.selectedIndex,   n(sundayTint.editValue));
    var holidaySw  = makePair("Holiday",  holidayColorDrop.selectedIndex,  n(holidayTint.editValue));
    var specialSw  = makePair("Special",  specialColorDrop.selectedIndex,  n(specialTint.editValue));

    // Grid swatch
    var gridSw;
    if (gridColorDrop.selectedIndex===0) gridSw = makeCMYK(doc, "GridColor", PRESET_CMYK["Gray"][0],PRESET_CMYK["Gray"][1],PRESET_CMYK["Gray"][2],PRESET_CMYK["Gray"][3]);
    else if (gridColorDrop.selectedIndex===1) gridSw = makeCMYK(doc, "GridColor", PRESET_CMYK["Black"][0],PRESET_CMYK["Black"][1],PRESET_CMYK["Black"][2],PRESET_CMYK["Black"][3]);
    else if (gridColorDrop.selectedIndex===2) gridSw = makeCMYK(doc, "GridColor", PRESET_CMYK["White"][0],PRESET_CMYK["White"][1],PRESET_CMYK["White"][2],PRESET_CMYK["White"][3]);
    else gridSw = makeCMYK(doc, "GridColor", n(cC.editValue), n(cM.editValue), n(cY.editValue), n(cK.editValue));

    var white = makeRGB(doc, "WhiteRGB", 255,255,255);
    var black = ensureBlack(doc);

    // ---------- Fonts & Styles ----------
    var baseFont; try{ baseFont = app.fonts.itemByName(fontName); }catch(e){ baseFont = app.fonts[0]; }
    function ensureParagraphStyle(name, props){ var s; try{ s=doc.paragraphStyles.itemByName(name); if(s.isValid){ s.properties=props; return s; } }catch(e){} s=doc.paragraphStyles.add({name:name}); s.properties=props; return s; }

    var stTitleSingle = ensureParagraphStyle("TitleSingle", { appliedFont: baseFont, pointSize: 28, justification: Justification.CENTER_ALIGN, fillColor: titleSingleFont });
    var stTitleYear   = ensureParagraphStyle("TitleYear",   { appliedFont: baseFont, pointSize: 24, justification: Justification.LEFT_ALIGN,  fillColor: titleYearFont });
    var stTitleMonth  = ensureParagraphStyle("TitleMonth",  { appliedFont: baseFont, pointSize: 24, justification: Justification.RIGHT_ALIGN, fillColor: titleMonthFont });

    var stWeekdayLabel= ensureParagraphStyle("WeekdayLabel",{ appliedFont: baseFont, pointSize: 12, justification: (dayNameCentered?Justification.CENTER_ALIGN:Justification.LEFT_ALIGN), fillColor: dayNameFontSw });
    var stDayNumber   = ensureParagraphStyle("DayNumber",   { appliedFont: baseFont, pointSize: 13, justification: Justification.LEFT_ALIGN, fillColor: textSw });
    var stHolidayName = ensureParagraphStyle("HolidayName", { appliedFont: baseFont, pointSize: 9,  justification: Justification.LEFT_ALIGN, fillColor: textSw });
    var stSpecialName = ensureParagraphStyle("SpecialName", { appliedFont: baseFont, pointSize: 9,  justification: Justification.LEFT_ALIGN, fillColor: textSw });

    // ---------- Dates (Holidays & Specials) ----------
    var holidayMap = {}, specialMap = {};
    if (["None","US Federal","Select CSV…"][holidayDrop.selectedIndex] === "US Federal") {
        holidayMap = usFederalHolidays(year);
    } else if (holidayDrop.selectedIndex === 2) {
        holidayMap = readCSVMap("Select Holidays CSV (YYYY-MM-DD,Name)");
    }
    if (specialDrop.selectedIndex === 1) {
        specialMap = readCSVMap("Select Special Dates CSV (YYYY-MM-DD,Name)");
    }

    // Quick counts so you know it worked (counts for selected year only)
    (function(){
        var h=0, s=0, yStr = String(year)+"-";
        for (var k in holidayMap) if (holidayMap.hasOwnProperty(k) && k.indexOf(yStr)===0) h++;
        for (var j in specialMap) if (specialMap.hasOwnProperty(j) && j.indexOf(yStr)===0) s++;
        alert("Loaded "+h+" holiday(s) and "+s+" special date(s) for "+year+".");
    })();

    // ---------- Drawing helpers ----------
    function addText(page, bounds, text, style, vCenter){
        var tf = page.textFrames.add();
        tf.geometricBounds = bounds;
        tf.contents = text;
        tf.parentStory.appliedParagraphStyle = style;
        if (vCenter) tf.textFramePreferences.verticalJustification = VerticalJustification.CENTER_ALIGN;
        tf.textFramePreferences.insetSpacing = [0,6,0,6];
        return tf;
    }
    function addRect(page, bounds, fill, stroke, strokeW){
        var r = page.rectangles.add(); r.geometricBounds = bounds;
        r.fillColor = fill ? fill : doc.swatches.itemByName("None");
        if (stroke){ r.strokeColor = stroke; r.strokeWeight = (strokeW||gridStrokePt); } else { r.strokeWeight = 0; }
        return r;
    }
    function weekdayLabels(){
        var shortBase = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
        var fullBase  = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
        var base = dayNameFull ? fullBase : shortBase;
        var start = weekStartsOnMonday ? 1 : 0, out=[]; for (var i=0;i<7;i++) out.push(base[(i+start)%7]); return out;
    }
    function firstWeekdayIndex(y,m){ var js=new Date(y,m,1).getDay(); return weekStartsOnMonday ? (js+6)%7 : js; }

    function drawTitleSingle(page, inner, m){
        var headerH = 44;
        addRect(page, [inner[0], inner[1], inner[0]+headerH, inner[3]], titleSingleFill, null, 0);
        addText(page, [inner[0], inner[1], inner[0]+headerH, inner[3]], monthName(m)+" "+year, stTitleSingle, true);
    }
    function drawTitleSplit(page, inner, m){
        var headerH = 44, mid = (inner[1] + inner[3]) / 2;
        addRect(page, [inner[0], inner[1], inner[0]+headerH, mid-2], titleYearFill, null, 0);
        addText(page, [inner[0], inner[1]+6, inner[0]+headerH, mid-8], String(year), stTitleYear, true);
        addRect(page, [inner[0], mid+2, inner[0]+headerH, inner[3]], titleMonthFill, null, 0);
        addText(page, [inner[0], mid+8, inner[0]+headerH, inner[3]-6], monthName(m), stTitleMonth, true);
    }

    function monthGrid(page, m){
        var b = page.bounds;
        var inner = [b[0]+mt, b[1]+mi, b[2]-mb, b[3]-mo];

        // Title
        if (titleStyleSplit) drawTitleSplit(page, inner, m); else drawTitleSingle(page, inner, m);

        // Day-name bar (use Weekday FULL color)
        var labelsTop = inner[0] + 44 + 10, labelsH = 28;
        addRect(page, [labelsTop, inner[1], labelsTop+labelsH, inner[3]], weekdaySw.full, null, 0);
        var labels = weekdayLabels(), colW = (inner[3]-inner[1])/7;
        for (var c=0;c<7;c++){
            var x1 = inner[1] + c*colW;
            addText(page, [labelsTop, x1+6, labelsTop+labelsH, x1+colW-6], labels[c], stWeekdayLabel, true);
        }

        // Grid geometry
        var gridTop = labelsTop+labelsH+6, rows=6;
        var gridH = inner[2]-gridTop, rowH = gridH/rows;

        // Fills + text first
        var startCol = firstWeekdayIndex(year, m), dMax = daysInMonth(year, m), d=1;
        for (var r2=0; r2<rows; r2++){
            for (var c2=0; c2<7; c2++){
                var idx = r2*7 + c2; if (idx < startCol) continue; if (d > dMax) break;
                var x1 = inner[1] + c2*colW, x2 = x1 + colW;
                var y1 = gridTop + r2*rowH, y2 = y1 + rowH;

                var isSunday = (!weekStartsOnMonday && c2===0) || (weekStartsOnMonday && c2===6);
                var isSaturday = (!weekStartsOnMonday && c2===6) || (weekStartsOnMonday && c2===5);

                var key = dateKey(year, m, d);
                var isHoliday = (holidayMap[key] !== undefined);
                var isSpecial = (!isHoliday && specialMap[key] !== undefined);

                var cellFill = weekdaySw.tint;
                if (isSaturday) cellFill = saturdaySw.tint;
                if (isSunday)   cellFill = sundaySw.tint;
                if (isSpecial)  cellFill = specialSw.tint; // special override
                if (isHoliday)  cellFill = holidaySw.tint; // holiday overrides all

                addRect(page, [y1, x1, y2, x2], cellFill, null, 0);
                addText(page, [y1+4, x1+6, y1+22, x2-6], String(d), stDayNumber, false);

                if (isHoliday)      addText(page, [y1+20, x1+6, y2-6, x2-6], holidayMap[key], stHolidayName, false);
                else if (isSpecial) addText(page, [y1+20, x1+6, y2-6, x2-6], specialMap[key], stSpecialName, false);

                if (DEBUG_MARK && (isHoliday || isSpecial)) {
                    var tri = page.polygons.add(); tri.strokeWeight = 0;
                    tri.fillColor = isHoliday ? holidaySw.full : specialSw.full;
                    tri.paths[0].entirePath = [[y1, x2-10], [y1+10, x2], [y1, x2]];
                }

                d++;
            }
        }

        // Grid on top
        for (var r = 0; r <= rows; r++) {
            var y = gridTop + r * rowH;
            var h = page.graphicLines.add();
            h.geometricBounds = [y, inner[1], y, inner[3]];
            h.strokeColor = gridSw; h.strokeWeight = gridStrokePt;
        }
        for (var c = 0; c <= 7; c++) {
            var xx = inner[1] + c * colW;
            var v = page.graphicLines.add();
            v.geometricBounds = [gridTop, xx, inner[2], xx];
            v.strokeColor = gridSw; v.strokeWeight = gridStrokePt;
        }
    }

    function imagePage(page, m){
        var b = page.bounds, bleedOff = doc.documentPreferences.documentBleedTopOffset||0;
        var img = page.rectangles.add();
        img.geometricBounds = [b[0]-bleedOff, b[1]-bleedOff, b[2]+bleedOff, b[3]+bleedOff];
        img.strokeWeight = 0; try{ img.contentType = ContentType.GRAPHIC_TYPE; }catch(e){}
        var barH = 36;
        addRect(page, [b[0], b[1], b[0]+barH, b[3]], titleSingleFill, null, 0);
        addText(page, [b[0], b[1], b[0]+barH, b[3]], monthName(m)+" "+year, stTitleSingle, true);
    }

    // ---------- Build pages ----------
    for (var pi=0; pi<doc.pages.length; pi++) applyMarginsToPage(doc.pages[pi]);

    for (var m=mStart; m<=mEnd; m++){
        if (pagesPerMonth===1){
            var p = (m===mStart)? doc.pages[0] : doc.pages.add();
            applyMarginsToPage(p); monthGrid(p, m);
        } else {
            var p1,p2;
            if (m===mStart){ if (doc.pages.length<2) doc.pages.add(); p1=doc.pages[0]; p2=doc.pages[1]; }
            else { p1=doc.pages.add(); p2=doc.pages.add(); }
            applyMarginsToPage(p1); applyMarginsToPage(p2);
            imagePage(p1, m); monthGrid(p2, m);
        }
    }

    try { app.activeWindow.zoom(ZoomOptions.FIT_PAGE); } catch(e){}

    alert("Calendar created: "+monthName(mStart)+" – "+monthName(mEnd)+" "+year+".");

})();
